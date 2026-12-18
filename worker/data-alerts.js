// Data problem emails: tell Fraser when report data stops coming in, instead of failing silently.
//
// Footfall vanished from every report in Dec 2026 (Datajam's monthly request limit) and nobody knew,
// because errors only went into report warnings. Every 15-minute cron run this checks:
//   * Datajam's monthly request limit reached               (once a month)
//   * a Datajam request failed for any other reason          (once a day)
//   * a running report's JamBox has had no footfall for FOOTFALL_STALE_DAYS days
//                                                            (once per JamBox until new footfall arrives)
//   * a client link's numbers couldn't be refreshed for SNAPSHOT_STALE_H hours, e.g. a Navori error
//                                                            (once per report a day)
// New problems found in one run go out in one email to DATA_ALERTS_EMAIL_TO (wrangler.toml [vars]),
// sent like the daily plays email. Each problem is remembered in notification_state so it's sent once.

import { json, requireAccess } from "./utils.js";
import { todayLondon, addDays } from "./billboard.js";
import { budgetStatus, deviceNeeds, ensureFootfallSchema } from "./footfall.js";
import { sendEmail } from "./daily-plays.js";

const FOOTFALL_STALE_DAYS = 4;   // the cron may refresh a JamBox only every couple of days on a small Datajam budget
const SNAPSHOT_STALE_H = 3;      // Navori sometimes refuses one refresh (one session per login); 3 hours rules that out

async function seen(env, key) {
  return !!(await env.DB.prepare("SELECT 1 FROM notification_state WHERE key = ?").bind(key).first());
}
function remember(env, key) {
  return env.DB.prepare(`INSERT INTO notification_state (key, value, updated_at) VALUES (?,?,?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .bind(key, "sent", new Date().toISOString());
}

const fmt = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

// Every problem there is right now: [{ key, title, detail }]. key says when it counts as new.
export async function findProblems(env) {
  await ensureFootfallSchema(env);
  const today = todayLondon();
  const out = [];

  const b = await budgetStatus(env);
  if (b.limited) {
    out.push({ key: `data-alert:datajam-limit:${b.month}`, title: "Datajam's monthly request limit has been reached",
      detail: `Datajam is refusing every request until next month (limit ${b.limit} a month), so no new footfall can be fetched ` +
        "for any report. Reports keep showing footfall already saved. To fix it sooner, ask Datajam to raise the account's " +
        "monthly API limit, then set DATAJAM_MONTHLY_LIMIT in wrangler.toml to match." });
  }

  const err = await env.DB.prepare("SELECT value, fetched_at FROM datajam_meta WHERE key = 'last-error'").first();
  if (err && Date.now() - Date.parse(err.fetched_at) < 86400e3) {
    let e = {};
    try { e = JSON.parse(err.value); } catch (_) { /* keep empty */ }
    out.push({ key: `data-alert:datajam-error:${today}`, title: "A Datajam request failed",
      detail: `${e.endpoint || "Request"}${e.device ? ` for JamBox ${e.device}` : ""} failed at ` +
        `${new Date(err.fetched_at).toLocaleString("en-GB", { timeZone: "Europe/London" })}: ${e.msg || "unknown error"}. ` +
        "The Pond will keep trying." });
  }

  // Running reports' JamBoxes with no footfall lately (missing, or all zero).
  for (const n of await deviceNeeds(env)) {
    if (!n.running) continue;
    const row = await env.DB.prepare(
      `SELECT MAX(date) AS d FROM datajam_footfall WHERE project = ? AND device = ? AND hours IS NOT NULL
         AND hours != '[0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]'`).bind(n.project, n.device).first();
    const last = row && row.d;
    if (last && last >= addDays(today, -FOOTFALL_STALE_DAYS)) continue;
    if (!last && n.from > addDays(today, -FOOTFALL_STALE_DAYS)) continue;   // report only just started
    out.push({ key: `data-alert:footfall-stale:${n.device}:${last || "none"}`, title: `No footfall coming in from JamBox ${n.device}`,
      detail: `${last ? `The latest footfall saved is from ${fmt(last)}` : "No footfall has been saved for it yet"}, and running ` +
        `reports use it, so their footfall charts have a gap.${b.limited ? " Most likely cause: Datajam's monthly limit (above)." :
          " Check the JamBox is online in Datajam, or whether Datajam requests are failing."}` });
  }

  // Client links whose numbers haven't refreshed for a while because of an error.
  const staleBefore = new Date(Date.now() - SNAPSHOT_STALE_H * 3600e3).toISOString();
  const { results: snaps } = await env.DB.prepare(
    `SELECT c.id, c.client_name, s.error, s.fetched_at FROM billboard_campaigns c JOIN billboard_snapshots s ON s.campaign_id = c.id
     WHERE c.share_enabled = 1 AND s.error IS NOT NULL AND (s.fetched_at IS NULL OR s.fetched_at < ?)
       AND (c.end_date IS NULL OR c.end_date >= ?)`).bind(staleBefore, addDays(today, -3)).all();
  for (const s of snaps) {
    out.push({ key: `data-alert:snapshot:${s.id}:${today}`, title: `Client link not updating: ${s.client_name}`,
      detail: `Its numbers ${s.fetched_at ? `were last updated ${new Date(s.fetched_at).toLocaleString("en-GB", { timeZone: "Europe/London" })}` :
        "have never loaded"}. Latest error: ${s.error}` });
  }
  return out;
}

function buildEmail(problems) {
  const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const subject = problems.length === 1 ? `The Pond: ${problems[0].title}` : `The Pond: ${problems.length} report data problems`;
  const text = problems.map((p) => `${p.title}\n${p.detail}`).join("\n\n") +
    "\n\nYou'll hear about each problem once. The Pond: https://pond.leapfrogadvertising.com";
  const html = `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;padding:24px;background:#fff;font-family:Poppins,Arial,Helvetica,sans-serif;color:#2b1533">
<div style="max-width:640px;margin:0 auto">
<h1 style="font-size:20px;color:#510780;margin:0 0 16px">Report data problems</h1>
${problems.map((p) => `<div style="margin:0 0 16px;padding:12px 16px;background:#eee0f5;border-radius:8px">
<p style="margin:0 0 6px;font-weight:600">${esc(p.title)}</p><p style="margin:0;font-size:14px;line-height:1.5">${esc(p.detail)}</p></div>`).join("\n")}
<p style="font-size:12px;color:#8b7797">You'll hear about each problem once. <a href="https://pond.leapfrogadvertising.com" style="color:#7a1ab5">Open The Pond</a></p>
</div></body></html>`;
  return { subject, text, html };
}

// Called by the 15-minute schedule (worker/notifications.js, which also makes notification_state).
export async function runDataAlerts(env) {
  const to = env.DATA_ALERTS_EMAIL_TO || env.DAILY_PLAYS_EMAIL_TO;
  if (!to) return { sent: false, reason: "no recipient" };
  const fresh = [];
  for (const p of await findProblems(env)) if (!(await seen(env, p.key))) fresh.push(p);
  if (!fresh.length) return { sent: false, problems: 0 };
  await sendEmail(env, { ...buildEmail(fresh), to });
  // Only after it's sent, so a failed send is tried again next run.
  await env.DB.batch(fresh.map((p) => remember(env, p.key)));
  return { sent: true, problems: fresh.length };
}

// GET /api/data-alerts: what would be emailed now (nothing is sent). POST (with X-Requested-With: pond)
// sends any problems not emailed yet, as the cron would. Behind Access like the rest.
export async function handleDataAlerts(request, env, pathname) {
  if (pathname !== "/api/data-alerts") return null;
  if (!(requireAccess(request) || env.DEV_LOCAL_EMAIL)) return json({ error: "unauthorized" }, 401);
  if (request.method === "POST") {
    if (request.headers.get("X-Requested-With") !== "pond") return json({ error: "missing X-Requested-With: pond" }, 400);
    try { return json(await runDataAlerts(env)); } catch (e) { return json({ error: String(e.message || e) }, 500); }
  }
  const problems = await findProblems(env);
  for (const p of problems) p.already_sent = await seen(env, p.key);
  return json({ budget: await budgetStatus(env), problems });
}
