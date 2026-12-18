// Daily plays email: each morning, one email listing every live billboard report that played
// fewer times yesterday than agreed, and any screen that was offline. Nothing is sent on a day when
// every report hit its number and every screen was up.
//
//   Which reports   live yesterday, with a 1/6 or 1/18 package, real plays (not a showcase link)
//                   and a way to find their ads (artworks, artwork keywords or a Navori playlist).
//   Agreed per day  each screen's agreed weekly rate (Screens tab) / 7, summed over the report's screens.
//   Underplayed     yesterday's plays on those screens (estimated on offline screens) < agreed per day. On the launch day the ads
//                   may have gone up part-way through, so it only counts below LAUNCH_SHARE of agreed.
//   Offline screens a screen that played under OFFLINE_SHARE of a normal day (its plays of every ad,
//                   against the median of the same weekday over the HISTORY_DAYS before) was offline for some of the day, or
//                   its plays haven't uploaded yet. Each report's plays there are then estimated from its
//                   own latest normal days on that screen, and the estimate is what's judged. The email
//                   lists offline screens even when nothing underplayed. Estimates stay in this email:
//                   client reports and the PDF show real plays only.
//   When            the 15-minute schedule (wrangler.toml), first run after RUN_FROM in UK time.
//                   Navori is read once per screen (HISTORY_DAYS + 1 days), one login for every report.
//   Who             DAILY_PLAYS_EMAIL_TO (comma-separated, wrangler.toml [vars]), sent with
//                   Cloudflare Email Service (send_email binding EMAIL, wrangler.toml).
//
//   GET  /api/daily-plays?date=YYYY-MM-DD   preview: the numbers plus the email it would send
//   POST /api/daily-plays?date=YYYY-MM-DD   send that email now (header X-Requested-With: pond)

import { json, requireAccess } from "./utils.js";
import {
  ensureSchema as ensureBillboardSchema, Navori, fetchCampaignData, todayLondon, addDays, campaignFromRow, screenFromRow,
  artworkKeywords,
} from "./billboard.js";

const RUN_FROM = { hour: 8, minute: 30 };   // UK time; yesterday's plays are in Navori by then
const LAUNCH_SHARE = 0.6;                    // keep in step with PARTIAL_LAUNCH_SHARE in public/billboard/model.js
const HISTORY_DAYS = 28;                     // days before the checked day that set a screen's normal day (one Navori read: max 31)
const MIN_SAME_WEEKDAY = 2;                  // same-weekday days needed to judge by weekday
const OFFLINE_SHARE = 0.8;                   // a screen that played under this share of a normal day was offline for some of it
const ESTIMATE_DAYS = 7;                     // a report's latest normal days on a screen, for its estimate
const MIN_SCALE_SHARE = 0.25;                // too little of the day left to scale up from below this
const MAX_ATTEMPTS = 4;                      // a failed send is tried again on the next few runs, then left
const POND_URL = "https://pond.leapfrogadvertising.com/";
const DEFAULT_FROM = "The Pond <pond@leapfrogadvertising.com>";
const ISO = /^\d{4}-\d{2}-\d{2}$/;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const niceDay = (iso) => {
  const [y, m, d] = iso.split("-").map(Number);
  return `${WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${d} ${MONTHS[m - 1]}`;
};
const num = (n) => Math.round(n).toLocaleString("en-GB");
const pct = (a, b) => `${Math.floor(a / b * 100)}%`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const errText = (e) => String((e && e.message) || e).slice(0, 200);

function londonNow() {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date());
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  return { hour: get("hour"), minute: get("minute") };
}

// ----------------------------------------------------------------------------- the check
const median = (xs) => {
  if (!xs.length) return null;
  const v = [...xs].sort((a, b) => a - b);
  return v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
};

// One Navori login for the whole run, and each screen's plays read once: reports on the same screens
// ask for the same player and dates, so they share the answer.
function sharedNavori(env) {
  const navori = new Navori(env);
  const read = navori.reportings.bind(navori);
  const memo = new Map();
  navori.reportings = (ids, start, end) => {
    const k = `${ids.join(",")}|${start}|${end}`;
    if (!memo.has(k)) memo.set(k, read(ids, start, end).catch((e) => { memo.delete(k); throw e; }));
    return memo.get(k);
  };
  return navori;
}

// Was the screen offline on `date`? Its plays of every ad that day against a normal day for it: the
// median of the same weekday over the HISTORY_DAYS before (opening hours differ by day, e.g. Kingsway
// on Sundays), or of every day if there aren't MIN_SAME_WEEKDAY of those yet. Days with no plays at all
// (before the screen went live) are left out. Switching off at closing time is part of a normal day.
const weekday = (iso) => new Date(`${iso}T12:00:00Z`).getUTCDay();
async function screenHealth(navori, screen, date) {
  const from = addDays(date, -HISTORY_DAYS);
  const totals = new Map();
  for (const r of await navori.reportings([screen.navori_player_id], from, date)) {
    const d = String(r.Date || "").slice(0, 10);
    totals.set(d, (totals.get(d) || 0) + Number(r.ImpressionCount || 0));
  }
  const past = [];
  for (let d = from; d < date; d = addDays(d, 1)) if ((totals.get(d) || 0) > 0) past.push(d);
  const normalFor = (day) => {
    const same = past.filter((d) => weekday(d) === weekday(day));
    return median((same.length >= MIN_SAME_WEEKDAY ? same : past).map((d) => totals.get(d)));
  };
  const normal = normalFor(date);
  const played = totals.get(date) || 0;
  if (!normal) return { name: screen.name, played, normal: null, share: null, offline: false, normalDays: [] };
  return {
    name: screen.name, played, normal, share: played / normal, offline: played < OFFLINE_SHARE * normal,
    normalDays: past.filter((d) => totals.get(d) >= OFFLINE_SHARE * normalFor(d)),
  };
}

// A report's plays on a screen that was offline: the median of its plays there on its latest normal
// days, or (no normal days since it started) what it played scaled up to a whole day.
function estimatePlays(h, byDay, played, campaignStart, date) {
  const days = h.normalDays.filter((d) => d >= campaignStart && d < date).slice(-ESTIMATE_DAYS);
  let est = null;
  let basis = "";
  if (days.length) {
    est = median(days.map((d) => byDay.get(d) || 0));
    basis = `its last ${days.length} normal day${days.length === 1 ? "" : "s"} there`;
  } else if (h.share >= MIN_SCALE_SHARE) {
    est = played / h.share;
    basis = "what it played, scaled up to a full day";
  }
  return est === null ? null : { plays: Math.max(played, Math.round(est)), basis };
}

export async function checkDay(env, date) {
  await ensureBillboardSchema(env);
  const { results } = await env.DB.prepare(
    `SELECT * FROM billboard_campaigns WHERE start_date <= ? AND end_date >= ? AND share_of_voice != '' ORDER BY client_name, id`)
    .bind(date, date).all();
  const { results: screenRows } = await env.DB.prepare("SELECT * FROM billboard_screens").all();
  const screensById = new Map(screenRows.map(screenFromRow).map((s) => [s.id, s]));
  const from = addDays(date, -HISTORY_DAYS);

  let navori = null;
  const health = new Map();   // screen id -> promise of screenHealth
  const healthOf = (s) => {
    if (!health.has(s.id)) health.set(s.id, screenHealth(navori, s, date));
    return health.get(s.id);
  };
  const out = { date, under: [], fine: [], skipped: [], errors: [], offline: [], screens: [] };
  for (const c of results.map(campaignFromRow)) {
    const base = { id: c.id, name: c.client_name, package: c.share_of_voice };
    if (c.demo_mode) { out.skipped.push({ ...base, reason: "showcase link (plays are modelled)" }); continue; }
    if (!c.artworks.length && !artworkKeywords(c).length && !c.navori_playlist) {
      out.skipped.push({ ...base, reason: "no artwork set on the report yet" });
      continue;
    }
    const key = c.share_of_voice === "1/6" ? "agreed_week_1_6" : "agreed_week_1_18";
    const screens = c.screen_ids.map((id) => screensById.get(id)).filter((s) => s && s.active && s[key]);
    if (!screens.length) { out.skipped.push({ ...base, reason: `no live screens with an agreed ${c.share_of_voice} rate` }); continue; }
    try {
      navori = navori || sharedNavori(env);
      // From HISTORY_DAYS back (not the report's start) so every report reads the same dates per screen.
      const data = await fetchCampaignData(env, { ...c, start_date: from, include_footfall: false }, screens, date, { navori });
      const perScreen = [];
      for (const s of screens) {
        const byDay = new Map();
        for (const p of data.plays) if (p.screen_id === s.id) byDay.set(p.date, (byDay.get(p.date) || 0) + p.plays);
        const played = byDay.get(date) || 0;
        let h = null;
        try { h = await healthOf(s); } catch (e) { console.error("screen health failed", s.name, e); }
        const estimate = h && h.offline ? estimatePlays(h, byDay, played, c.start_date, date) : null;
        perScreen.push({ name: s.name, played, agreed: s[key] / 7, offline: !!(h && h.offline),
          share: h ? h.share : null, estimate: estimate ? estimate.plays : null, basis: estimate ? estimate.basis : "" });
      }
      const played = perScreen.reduce((a, s) => a + s.played, 0);
      const counted = perScreen.reduce((a, s) => a + (s.estimate === null ? s.played : s.estimate), 0);
      const agreed = perScreen.reduce((a, s) => a + s.agreed, 0);
      const launch = date === c.start_date;
      const estimated = perScreen.some((s) => s.estimate !== null);
      const row = { ...base, launch, played, counted, estimated, agreed, screens: perScreen };
      (counted < (launch ? LAUNCH_SHARE : 1) * agreed ? out.under : out.fine).push(row);
    } catch (e) {
      out.errors.push({ ...base, error: errText(e) });
    }
  }
  // Offline screens, with what each report on them is estimated to have played.
  for (const [id, p] of health) {
    let h;
    try { h = await p; } catch (_) { continue; }
    out.screens.push({ id, name: h.name, played: h.played, normal: h.normal, share: h.share, offline: h.offline });
    if (!h.offline) continue;
    const reports = [...out.under, ...out.fine].flatMap((c) => c.screens.filter((s) => s.name === h.name)
      .map((s) => ({ name: c.name, played: s.played, estimate: s.estimate, basis: s.basis })));
    out.offline.push({ id, name: h.name, played: h.played, normal: h.normal, share: h.share, reports });
  }
  out.offline.sort((a, b) => a.name.localeCompare(b.name));
  out.under.sort((a, b) => a.counted / a.agreed - b.counted / b.agreed);   // worst first
  return out;
}

// ----------------------------------------------------------------------------- the email
export const shouldEmail = (r) => !!(r.under.length || r.errors.length || r.offline.length);

export function buildEmail(r) {
  const day = niceDay(r.date);
  const n = r.under.length;
  const off = r.offline.length;
  const offText = off === 1 ? `${r.offline[0].name} offline` : `${off} screens offline`;
  const subject = n
    ? `${n === 1 ? r.under[0].name : `${n} campaigns`} underplayed on ${day}${off ? ` (${offText})` : ""}`
    : off ? `${offText} on ${day}` : `Daily plays check for ${day}: some reports couldn't be checked`;

  const screenNote = (s) => {
    if (s.offline) return s.estimate === null ? "screen offline, no estimate" : `screen offline: estimated ${num(s.estimate)}`;
    return s.played === 0 ? "no plays: ad not scheduled here?" : s.played < s.agreed ? "under" : "";
  };
  const screenColour = (s) => (s.offline ? "#7a1ab5" : s.played === 0 ? "#c62828" : s.played < s.agreed ? "#b45309" : "#8b7797");
  const text = [];
  const html = [];
  const P = 'style="margin:0 0 14px;font-size:15px;line-height:1.5;color:#2b1533"';
  const TD = 'style="padding:6px 10px;border-bottom:1px solid #eee0f5;font-size:14px;color:#2b1533"';
  const TDR = 'style="padding:6px 10px;border-bottom:1px solid #eee0f5;font-size:14px;color:#2b1533;text-align:right;white-space:nowrap"';
  const TH = 'style="padding:6px 10px;border-bottom:2px solid #510780;font-size:12px;color:#8b7797;text-align:left;font-weight:600"';
  const THR = TH.replace("text-align:left", "text-align:right");

  if (n) {
    text.push(`These campaigns played fewer times than agreed on ${day}:`, "");
    html.push(`<p ${P}>These campaigns played fewer times than agreed on <strong>${esc(day)}</strong>:</p>`);
    for (const c of r.under) {
      const short = c.agreed - c.counted;
      const est = c.estimated ? ", counting estimates for offline screens" : "";
      text.push(`${c.name} (${c.package}${c.launch ? ", launch day" : ""}): ${num(c.counted)} of ${num(c.agreed)} agreed plays (${pct(c.counted, c.agreed)})${est}, ${num(short)} short`);
      for (const s of c.screens) {
        const note = screenNote(s);
        text.push(`  ${s.name}: ${num(s.played)} of ${num(s.agreed)}${note ? ` (${note})` : ""}`);
      }
      text.push("");
      html.push(`<div style="margin:0 0 22px;padding:14px 16px;border:1px solid #eee0f5;border-left:4px solid #7a1ab5;border-radius:6px">
<p style="margin:0 0 4px;font-size:16px;font-weight:700;color:#2b1533">${esc(c.name)}</p>
<p style="margin:0 0 10px;font-size:14px;color:#510780">${num(c.counted)} of ${num(c.agreed)} agreed plays (<strong>${pct(c.counted, c.agreed)}</strong>)${esc(est)}, ${num(short)} short
<span style="color:#8b7797">&nbsp;·&nbsp;${esc(c.package)}${c.launch ? " · launch day" : ""}</span></p>
<table role="presentation" cellspacing="0" cellpadding="0" style="border-collapse:collapse;width:100%">
<tr><th ${TH}>Screen</th><th ${THR}>Played</th><th ${THR}>Agreed</th><th ${TH}></th></tr>
${c.screens.map((s) => `<tr><td ${TD}>${esc(s.name)}</td><td ${TDR}>${num(s.played)}</td><td ${TDR}>${num(s.agreed)}</td>` +
  `<td ${TD.replace("color:#2b1533", `color:${screenColour(s)}`)}>${esc(screenNote(s))}</td></tr>`).join("\n")}
</table></div>`);
    }
  }
  if (off) {
    const intro = `${off === 1 ? "This screen was" : "These screens were"} offline for some or all of ${day} ` +
      "(fewer plays of every ad than on a normal day), so each campaign's plays there are estimated from its latest normal days:";
    text.push(intro, "");
    html.push(`<p ${P}>${esc(intro)}</p>`);
    for (const o of r.offline) {
      const head = `${o.name}: ${num(o.played)} plays of all ads, against ${num(o.normal)} on a normal day (${pct(o.played, o.normal)})`;
      const lines = o.reports.map((x) => `${x.name}: played ${num(x.played)}, ` +
        (x.estimate === null ? "no estimate (no normal days yet)" : `estimated ${num(x.estimate)} from ${x.basis}`));
      text.push(head, ...lines.map((l) => `  ${l}`), "");
      html.push(`<div style="margin:0 0 18px;padding:12px 16px;background:#eee0f5;border-radius:6px">
<p style="margin:0 0 6px;font-size:15px;font-weight:700;color:#2b1533">${esc(o.name)}</p>
<p style="margin:0 0 8px;font-size:14px;color:#510780">${num(o.played)} plays of all ads, against ${num(o.normal)} on a normal day (<strong>${pct(o.played, o.normal)}</strong>)</p>
<p style="margin:0;font-size:14px;line-height:1.6;color:#2b1533">${lines.length ? lines.map(esc).join("<br>") : "No checked campaigns on this screen."}</p></div>`);
    }
  }
  // Campaigns that hit their total but had nothing on a working screen (the ad missing there).
  const dark = new Map();   // screen -> campaign names
  for (const c of r.fine) for (const s of c.screens) if (s.played === 0 && !s.offline) dark.set(s.name, [...(dark.get(s.name) || []), c.name]);
  if (dark.size) {
    const lines = [...dark].map(([screen, names]) => `${screen}: ${names.join(", ")}`);
    text.push("These campaigns hit their total, but a working screen had no plays for them:", ...lines.map((l) => `  ${l}`), "");
    html.push(`<p ${P}><strong>These campaigns hit their total, but a working screen had no plays for them:</strong><br>${lines.map(esc).join("<br>")}</p>`);
  }
  if (r.errors.length) {
    text.push("Couldn't check:");
    for (const e of r.errors) text.push(`  ${e.name}: ${e.error}`);
    text.push("");
    html.push(`<p ${P}><strong>Couldn't check:</strong><br>${r.errors.map((e) => `${esc(e.name)}: ${esc(e.error)}`).join("<br>")}</p>`);
  }
  const noArtwork = r.skipped.filter((s) => /artwork/.test(s.reason));
  if (noArtwork.length) {
    const names = noArtwork.map((s) => s.name).join(", ");
    text.push(`Not checked because the report has no artwork set yet: ${names}`, "");
    html.push(`<p style="margin:0 0 14px;font-size:13px;line-height:1.5;color:#8b7797">Not checked because the report has no artwork set yet: ${esc(names)}</p>`);
  }
  const others = r.fine.length
    ? ` ${r.fine.length} other live campaign${r.fine.length === 1 ? "" : "s"} hit ${r.fine.length === 1 ? "its" : "their"} number.` : "";
  const foot = `Agreed per day is each screen's agreed weekly rate divided by 7. Estimates are for this email only; client reports show real plays.${others}`;
  text.push(foot, `Billboard Reporting: ${POND_URL}`);
  html.push(`<p style="margin:18px 0 0;font-size:12px;line-height:1.5;color:#8b7797">${esc(foot)}<br>
<a href="${POND_URL}" style="color:#510780">Open Billboard Reporting in The Pond</a></p>`);

  return {
    subject,
    text: text.join("\n"),
    html: `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;padding:24px;background:#ffffff;font-family:Poppins,Arial,Helvetica,sans-serif">
<div style="max-width:640px;margin:0 auto">${html.join("\n")}</div></body></html>`,
  };
}

function recipients(env) {
  return String(env.DAILY_PLAYS_EMAIL_TO || "").split(",").map((s) => s.trim()).filter(Boolean);
}

// mail.to (optional): a comma-separated list instead of DAILY_PLAYS_EMAIL_TO (worker/data-alerts.js uses it).
export async function sendEmail(env, mail) {
  if (!env.EMAIL || typeof env.EMAIL.send !== "function") throw new Error("EMAIL binding is not set up (wrangler.toml send_email)");
  const to = mail.to ? String(mail.to).split(",").map((x) => x.trim()).filter(Boolean) : recipients(env);
  if (!to.length) throw new Error("No email recipients set");
  const from = String(env.DAILY_PLAYS_EMAIL_FROM || DEFAULT_FROM);
  const m = from.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  const res = await env.EMAIL.send({
    from: m ? { name: m[1].trim(), email: m[2].trim() } : from,
    to, subject: mail.subject, text: mail.text, html: mail.html,
  });
  return { to, id: (res && res.messageId) || null };
}

// ----------------------------------------------------------------------------- schedule
async function getState(env, key) {
  const r = await env.DB.prepare("SELECT value FROM notification_state WHERE key = ?").bind(key).first();
  return r ? r.value : null;
}
function setState(env, key, value) {
  return env.DB.prepare(`INSERT INTO notification_state (key, value, updated_at) VALUES (?,?,?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .bind(key, value, new Date().toISOString()).run();
}

// Called by the 15-minute schedule (worker/notifications.js, which also makes notification_state).
export async function runDailyPlaysEmail(env) {
  const now = londonNow();
  if (now.hour * 60 + now.minute < RUN_FROM.hour * 60 + RUN_FROM.minute) return;
  const date = addDays(todayLondon(), -1);
  const key = `daily-plays-email:${date}`;
  const state = JSON.parse((await getState(env, key)) || "{}");
  if (state.done || (state.attempts || 0) >= MAX_ATTEMPTS) return;
  const attempts = (state.attempts || 0) + 1;
  await setState(env, key, JSON.stringify({ attempts }));   // before the slow part, so overlapping runs don't both send
  try {
    const r = await checkDay(env, date);
    if (!shouldEmail(r)) {
      await setState(env, key, JSON.stringify({ attempts, done: true, sent: false, checked: r.fine.length }));
      return;
    }
    const sent = await sendEmail(env, buildEmail(r));
    await setState(env, key, JSON.stringify({ attempts, done: true, sent: true, under: r.under.map((c) => c.id),
      offline: r.offline.map((o) => o.id), id: sent.id }));
  } catch (e) {
    console.error("daily plays email failed", e);
    await setState(env, key, JSON.stringify({ attempts, error: errText(e) }));
  }
}

// ----------------------------------------------------------------------------- preview / send now
export async function handleDailyPlays(request, env, pathname) {
  if (pathname !== "/api/daily-plays") return null;
  const email = requireAccess(request) || env.DEV_LOCAL_EMAIL;
  if (!email) return json({ error: "unauthorized" }, 401);
  const date = new URL(request.url).searchParams.get("date") || addDays(todayLondon(), -1);
  if (!ISO.test(date) || date >= todayLondon()) return json({ error: "date must be a finished day, as YYYY-MM-DD" }, 400);
  let res;
  try {
    if (request.method === "GET") {
      const r = await checkDay(env, date);
      res = json({ ...r, would_send: shouldEmail(r), to: recipients(env), email: buildEmail(r) });
    } else if (request.method === "POST") {
      if (request.headers.get("X-Requested-With") !== "pond") return json({ error: "refused" }, 403);
      const r = await checkDay(env, date);
      const sent = await sendEmail(env, buildEmail(r));
      res = json({ ok: true, ...sent, under: r.under.length, errors: r.errors.length });
    } else {
      res = json({ error: "not found" }, 404);
    }
  } catch (e) {
    console.error("daily plays route failed", e);
    res = json({ error: `Something went wrong: ${errText(e)}` }, 500);
  }
  res.headers.set("Cache-Control", "no-store");
  return res;
}
