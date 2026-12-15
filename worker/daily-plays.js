// Daily plays email: each morning, one email listing every live billboard report that played
// fewer times yesterday than agreed. Nothing is sent on a day when every report hit its number.
//
//   Which reports   live yesterday, with a 1/6 or 1/18 package, real plays (not a showcase link)
//                   and a way to find their ads (artworks, artwork keywords or a Navori playlist).
//   Agreed per day  each screen's agreed weekly rate (Screens tab) / 7, summed over the report's screens.
//   Underplayed     yesterday's plays on those screens < agreed per day. On the launch day the ads
//                   may have gone up part-way through, so it only counts below LAUNCH_SHARE of agreed.
//   When            the 15-minute schedule (wrangler.toml), first run after RUN_FROM in UK time.
//                   Navori is read for one day only, one login shared by every report.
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
export async function checkDay(env, date) {
  await ensureBillboardSchema(env);
  const { results } = await env.DB.prepare(
    `SELECT * FROM billboard_campaigns WHERE start_date <= ? AND end_date >= ? AND share_of_voice != '' ORDER BY client_name, id`)
    .bind(date, date).all();
  const { results: screenRows } = await env.DB.prepare("SELECT * FROM billboard_screens").all();
  const screensById = new Map(screenRows.map(screenFromRow).map((s) => [s.id, s]));

  let navori = null;
  const out = { date, under: [], fine: [], skipped: [], errors: [] };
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
      navori = navori || new Navori(env);
      const data = await fetchCampaignData(env, { ...c, start_date: date, include_footfall: false }, screens, date, { navori });
      const perScreen = screens.map((s) => ({
        name: s.name,
        played: data.plays.filter((p) => p.screen_id === s.id && p.date === date).reduce((a, p) => a + p.plays, 0),
        agreed: s[key] / 7,
      }));
      const played = perScreen.reduce((a, s) => a + s.played, 0);
      const agreed = perScreen.reduce((a, s) => a + s.agreed, 0);
      const launch = date === c.start_date;
      const row = { ...base, launch, played, agreed, screens: perScreen };
      (played < (launch ? LAUNCH_SHARE : 1) * agreed ? out.under : out.fine).push(row);
    } catch (e) {
      out.errors.push({ ...base, error: errText(e) });
    }
  }
  out.under.sort((a, b) => a.played / a.agreed - b.played / b.agreed);   // worst first
  return out;
}

// ----------------------------------------------------------------------------- the email
export function buildEmail(r) {
  const day = niceDay(r.date);
  const n = r.under.length;
  const subject = n
    ? `${n === 1 ? r.under[0].name : `${n} campaigns`} underplayed on ${day}`
    : `Daily plays check for ${day}: some reports couldn't be checked`;

  const screenNote = (s) => (s.played === 0 ? "no plays: screen offline or ad not scheduled?" : s.played < s.agreed ? "under" : "");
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
      const short = c.agreed - c.played;
      text.push(`${c.name} (${c.package}${c.launch ? ", launch day" : ""}): ${num(c.played)} of ${num(c.agreed)} agreed plays (${pct(c.played, c.agreed)}), ${num(short)} short`);
      for (const s of c.screens) {
        const note = screenNote(s);
        text.push(`  ${s.name}: ${num(s.played)} of ${num(s.agreed)}${note ? ` (${note})` : ""}`);
      }
      text.push("");
      html.push(`<div style="margin:0 0 22px;padding:14px 16px;border:1px solid #eee0f5;border-left:4px solid #7a1ab5;border-radius:6px">
<p style="margin:0 0 4px;font-size:16px;font-weight:700;color:#2b1533">${esc(c.name)}</p>
<p style="margin:0 0 10px;font-size:14px;color:#510780">${num(c.played)} of ${num(c.agreed)} agreed plays (<strong>${pct(c.played, c.agreed)}</strong>), ${num(short)} short
<span style="color:#8b7797">&nbsp;·&nbsp;${esc(c.package)}${c.launch ? " · launch day" : ""}</span></p>
<table role="presentation" cellspacing="0" cellpadding="0" style="border-collapse:collapse;width:100%">
<tr><th ${TH}>Screen</th><th ${THR}>Played</th><th ${THR}>Agreed</th><th ${TH}></th></tr>
${c.screens.map((s) => {
  const note = screenNote(s);
  const colour = s.played === 0 ? "#c62828" : s.played < s.agreed ? "#b45309" : "#8b7797";
  return `<tr><td ${TD}>${esc(s.name)}</td><td ${TDR}>${num(s.played)}</td><td ${TDR}>${num(s.agreed)}</td><td ${TD.replace("color:#2b1533", `color:${colour}`)}>${esc(note)}</td></tr>`;
}).join("\n")}
</table></div>`);
    }
  }
  // Campaigns that hit their total but had a screen with nothing on it (a screen down, or the ad missing there).
  const dark = new Map();   // screen -> campaign names
  for (const c of r.fine) for (const s of c.screens) if (s.played === 0) dark.set(s.name, [...(dark.get(s.name) || []), c.name]);
  if (dark.size) {
    const lines = [...dark].map(([screen, names]) => `${screen}: ${names.join(", ")}`);
    text.push("These campaigns hit their total, but a screen had no plays for them:", ...lines.map((l) => `  ${l}`), "");
    html.push(`<p ${P}><strong>These campaigns hit their total, but a screen had no plays for them:</strong><br>${lines.map(esc).join("<br>")}</p>`);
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
  const foot = `Agreed per day is each screen's agreed weekly rate divided by 7.${others}`;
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

async function sendEmail(env, mail) {
  if (!env.EMAIL || typeof env.EMAIL.send !== "function") throw new Error("EMAIL binding is not set up (wrangler.toml send_email)");
  const to = recipients(env);
  if (!to.length) throw new Error("DAILY_PLAYS_EMAIL_TO is empty");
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
    if (!r.under.length && !r.errors.length) {
      await setState(env, key, JSON.stringify({ attempts, done: true, sent: false, checked: r.fine.length }));
      return;
    }
    const sent = await sendEmail(env, buildEmail(r));
    await setState(env, key, JSON.stringify({ attempts, done: true, sent: true, under: r.under.map((c) => c.id), id: sent.id }));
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
      res = json({ ...r, would_send: !!(r.under.length || r.errors.length), to: recipients(env), email: buildEmail(r) });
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
