// Datajam footfall cache + monthly request budget.
//
// Datajam caps the account at a fixed number of API requests a month (100 when this was written,
// Dec 2026; DATAJAM_MONTHLY_LIMIT in wrangler.toml). Past that it answers HTTP 429 to everything
// until the next month. Before this module, every hourly client-link refresh re-fetched each
// report's whole footfall history (one request per 30 days per JamBox), about 11,700 requests by
// 18 Dec, so footfall disappeared from every report.
//
// Now:
//   * Footfall is stored per JamBox per day in D1 (datajam_footfall). Every report reads it from
//     there; a day is fetched once and shared by every report that uses that JamBox.
//   * A day counts as settled once it was fetched two or more days after it (late uploads from a
//     JamBox that was offline have arrived by then). Unsettled days are fetched again.
//   * The cron (refreshFootfallCache) does the fetching: the running reports' JamBoxes get their
//     latest days (at most hourly), and older days that to-do reports need are filled in, newest
//     first. Each request covers up to 30 days, so one request per JamBox catches up a gap.
//   * Every Datajam request goes through datajamCall(), which counts it in datajam_usage and
//     spreads the month's budget evenly: by any moment the cron may have used only its share of
//     the month so far. A reserve is kept for the Billboard Reporting tab (opening a report can
//     fetch days the cache is missing). After a 429 nothing more is sent until the next month.
//   * Client links never fetch: they read the cache.

import { datajamGet, todayLondon, addDays, daysBetween } from "./billboard.js";

const DEFAULT_MONTHLY_LIMIT = 100;
const MIN_REFRESH_MIN = 55;          // a running report's JamBox is re-fetched at most this often
const MAX_AUTO_CALLS_PER_RUN = 6;    // per 15-minute cron run
const MAX_MANUAL_CALLS = 12;         // per report opened in the Billboard Reporting tab
const RUNNING_GRACE_DAYS = 3;        // keep refreshing a report's JamBox this long after it ends
const DEVICE_INFO_EVERY_H = 6;       // JamBox online check (worker/notifications.js)

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS datajam_footfall (
     project TEXT NOT NULL,
     device TEXT NOT NULL,
     date TEXT NOT NULL,              -- YYYY-MM-DD
     hours TEXT,                      -- JSON array of 24 hourly counts; NULL = Datajam had no row that day
     fetched_at TEXT NOT NULL,        -- ISO time of the request that returned it
     PRIMARY KEY (project, device, date))`,
  `CREATE TABLE IF NOT EXISTS datajam_usage (
     month TEXT PRIMARY KEY,          -- YYYY-MM (UTC)
     calls INTEGER NOT NULL DEFAULT 0,
     limited_at TEXT,                 -- set when Datajam answered "limit reached": no more calls this month
     limit_msg TEXT)`,
  `CREATE TABLE IF NOT EXISTS datajam_meta (
     key TEXT PRIMARY KEY,
     value TEXT,
     fetched_at TEXT NOT NULL)`,
];

let schemaReady = false;
export async function ensureFootfallSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  schemaReady = true;
}

// --------------------------------------------------------------------------- budget
export class DatajamLimitError extends Error {
  constructor(message) { super(message); this.status = 429; this.datajamLimit = true; }
}

const monthKey = (d = new Date()) => d.toISOString().slice(0, 7);
const monthLimit = (env) => Math.max(1, Number(env.DATAJAM_MONTHLY_LIMIT) || DEFAULT_MONTHLY_LIMIT);
// Kept back from the cron for reports opened in the tab (and the Screens tab's JamBox list).
const manualReserve = (limit) => Math.max(5, Math.round(limit * 0.1));

async function usage(env) {
  const row = await env.DB.prepare("SELECT calls, limited_at, limit_msg FROM datajam_usage WHERE month=?")
    .bind(monthKey()).first();
  return row || { calls: 0, limited_at: null, limit_msg: null };
}

// How many requests the cron may have made by now: its budget spread evenly over the month,
// plus one day's worth so it can start straight away on the 1st.
function autoAllowance(limit, now = new Date()) {
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  const days = (end - start) / 86400e3;
  const elapsedDays = (now - start) / 86400e3;
  const budget = limit - manualReserve(limit);
  return Math.min(budget, Math.floor(budget * (elapsedDays + 1) / days));
}

// kind "auto" (cron) or "manual" (someone in the Billboard Reporting tab).
export async function canSpend(env, kind) {
  await ensureFootfallSchema(env);
  const u = await usage(env);
  if (u.limited_at) return false;
  const limit = monthLimit(env);
  return kind === "manual" ? u.calls < limit : u.calls < autoAllowance(limit);
}

export async function budgetStatus(env) {
  await ensureFootfallSchema(env);
  const u = await usage(env);
  const limit = monthLimit(env);
  return { month: monthKey(), calls: u.calls, limit, auto_allowance_now: autoAllowance(limit),
    limited: !!u.limited_at, limited_at: u.limited_at, limit_msg: u.limit_msg };
}

// Every Datajam request goes through here. Throws DatajamLimitError (without sending anything)
// when the budget is spent or Datajam already said this month's limit is reached.
export async function datajamCall(env, kind, endpoint, body) {
  if (!(await canSpend(env, kind))) {
    const u = await usage(env);
    throw new DatajamLimitError(u.limited_at
      ? "Datajam's monthly request limit has been reached, so footfall can't be fetched until next month."
      : `The Pond has used its share of this month's Datajam requests (${u.calls} of ${monthLimit(env)}); it will fetch more later.`);
  }
  const month = monthKey();
  // Count it before sending, so requests running in parallel can't overshoot.
  await env.DB.prepare(`INSERT INTO datajam_usage (month, calls) VALUES (?, 1)
    ON CONFLICT(month) DO UPDATE SET calls = calls + 1`).bind(month).run();
  try {
    return await datajamGet(env, endpoint, body);
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (/rate limit|monthly api limit|HTTP 429/i.test(msg)) {
      await env.DB.prepare("UPDATE datajam_usage SET limited_at=?, limit_msg=? WHERE month=? AND limited_at IS NULL")
        .bind(new Date().toISOString(), msg.slice(0, 300), month).run();
      throw new DatajamLimitError("Datajam's monthly request limit has been reached, so footfall can't be fetched until next month.");
    }
    // Remembered for the error email (worker/data-alerts.js).
    await env.DB.prepare(`INSERT INTO datajam_meta (key, value, fetched_at) VALUES ('last-error', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, fetched_at=excluded.fetched_at`)
      .bind(JSON.stringify({ endpoint, device: body && body.device_number, msg: msg.slice(0, 300) }), new Date().toISOString()).run();
    throw e;
  }
}

// --------------------------------------------------------------------------- fetching into the cache
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// GetData rows say "14-May" with no year: map each day of the (<=30-day) request back to its date.
function dayMonthLookup(start, end) {
  const out = {};
  for (let d = start; d <= end; d = addDays(d, 1)) {
    const dt = new Date(`${d}T00:00:00Z`);
    out[`${dt.getUTCDate()}-${MONTHS[dt.getUTCMonth()]}`] = d;
  }
  return out;
}
function dayMonthKey(text) {
  const [day, mon] = String(text || "").split("-");
  return `${parseInt(day, 10)}-${(mon || "").trim().slice(0, 3).toLowerCase()}`;
}

// One GetData request (start..end, at most 30 days, never past today), stored day by day.
// Days Datajam returns nothing for are stored as NULL so they aren't asked for again once settled.
async function fetchRange(env, kind, project, device, start, end) {
  const today = todayLondon();
  if (end > today) end = today;
  if (daysBetween(start, end) > 29) start = addDays(end, -29);
  const data = await datajamCall(env, kind, "GetData", {
    project_name: project, device_number: device, start_date: start, end_date: end, type_data: "Impression",
    filter: "Default",
  });
  const lookup = dayMonthLookup(start, end);
  const byDate = {};
  for (const r of (data && data.device_info) || []) {
    if (r.Device === "Aggr Data") continue;
    const date = lookup[dayMonthKey(r.Date)];
    if (!date || byDate[date]) continue;
    byDate[date] = Array.from({ length: 24 }, (_, h) => Number(r[`hour${String(h).padStart(2, "0")}`] || 0));
  }
  const now = new Date().toISOString();
  const stmts = [];
  for (let d = start; d <= end; d = addDays(d, 1)) {
    stmts.push(env.DB.prepare(`INSERT INTO datajam_footfall (project, device, date, hours, fetched_at) VALUES (?,?,?,?,?)
      ON CONFLICT(project, device, date) DO UPDATE SET hours=excluded.hours, fetched_at=excluded.fetched_at`)
      .bind(project, device, d, byDate[d] ? JSON.stringify(byDate[d]) : null, now));
  }
  await env.DB.batch(stmts);
  return { start, end, days: stmts.length };
}

const londonDate = (isoTime) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(isoTime));
const settled = (row) => londonDate(row.fetched_at) >= addDays(row.date, 2);

async function cachedRows(env, project, device, start, end) {
  const { results } = await env.DB.prepare(
    "SELECT date, hours, fetched_at FROM datajam_footfall WHERE project=? AND device=? AND date BETWEEN ? AND ? ORDER BY date")
    .bind(project, device, start, end).all();
  return results;
}

// Dates in start..end (capped at today) that still need fetching: never fetched, or not settled.
function datesToFetch(rows, start, end) {
  const today = todayLondon();
  if (end > today) end = today;
  const byDate = new Map(rows.map((r) => [r.date, r]));
  const out = [];
  for (let d = start; d <= end; d = addDays(d, 1)) {
    const r = byDate.get(d);
    if (!r || !settled(r)) out.push(d);
  }
  return out;
}

// Group sorted dates into requests of up to 30 days each, newest first.
function requestsFor(dates) {
  const out = [];
  let i = dates.length - 1;
  while (i >= 0) {
    const end = dates[i];
    const floor = addDays(end, -29);
    let j = i;
    while (j - 1 >= 0 && dates[j - 1] >= floor) j--;
    out.push([dates[j], end]);
    i = j - 1;
  }
  return out;
}

// --------------------------------------------------------------------------- reading (reports)
// Footfall for one JamBox, start..end, from the cache. With opts.fetch = "manual" (a report opened
// in the Billboard Reporting tab) missing or unsettled days are fetched first, within the budget.
// Returns { rows: [{date, hours}], missing: n days with nothing cached, note: why (or null) }.
export async function footfallDays(env, project, device, start, end, opts = {}) {
  await ensureFootfallSchema(env);
  let note = null;
  if (opts.fetch === "manual") {
    let rows = await cachedRows(env, project, device, start, end);
    const reqs = requestsFor(datesToFetch(rows, start, end)).slice(0, MAX_MANUAL_CALLS);
    for (const [s, e] of reqs) {
      try {
        await fetchRange(env, "manual", project, device, s, e);
      } catch (err) {
        note = err.message;
        break;
      }
    }
  }
  const rows = await cachedRows(env, project, device, start, end);
  const today = todayLondon();
  const last = end > today ? today : end;
  const out = rows.filter((r) => r.hours).map((r) => ({ date: r.date, hours: JSON.parse(r.hours) }));
  const missing = Math.max(0, daysBetween(start, last) + 1 - rows.length);
  if (missing && !note) {
    const b = await budgetStatus(env);
    note = b.limited ? "Datajam's monthly request limit has been reached, so the rest can't be fetched until next month."
      : "Not fetched from Datajam yet: The Pond fills footfall in gradually to stay within Datajam's monthly request limit.";
  }
  return { rows: out, missing, note };
}

// --------------------------------------------------------------------------- cron
// Which JamBoxes matter, and from when: every to-do report with footfall on, by its screens' JamBoxes.
export async function deviceNeeds(env) {
  const today = todayLondon();
  const { results: screens } = await env.DB.prepare(
    "SELECT id, datajam_project, datajam_device FROM billboard_screens WHERE datajam_device IS NOT NULL AND datajam_project IS NOT NULL").all();
  const byScreen = new Map(screens.map((s) => [s.id, [s.datajam_project, s.datajam_device]]));
  const { results: campaigns } = await env.DB.prepare(
    `SELECT start_date, end_date, screen_ids FROM billboard_campaigns
     WHERE include_footfall = 1 AND report_status = 'to_do' AND start_date IS NOT NULL AND start_date <= ?`).bind(today).all();
  const needs = new Map();   // "project|device" -> { project, device, from, running }
  for (const c of campaigns) {
    let ids = [];
    try { ids = JSON.parse(c.screen_ids || "[]"); } catch (_) { /* bad JSON: skip */ }
    const end = c.end_date || today;
    const running = end >= addDays(today, -RUNNING_GRACE_DAYS);
    for (const id of ids) {
      const pd = byScreen.get(id);
      if (!pd) continue;
      const k = pd.join("|");
      const n = needs.get(k) || { project: pd[0], device: pd[1], from: c.start_date, running: false };
      if (c.start_date < n.from) n.from = c.start_date;
      n.running = n.running || running;
      needs.set(k, n);
    }
  }
  return [...needs.values()];
}

// A JamBox put in after a report started (e.g. Kingsway's, Nov 2026) has nothing before it went in.
// Once the cron has found 14+ settled empty days just before the first day with data, it stops going
// further back. (Opening an older report in the tab can still fetch those days.)
const EMPTY_RUN_DAYS = 14;
function installedFrom(rows) {
  const first = rows.findIndex((r) => r.hours);
  if (first < 0) return "";
  let run = 0;
  for (let i = first - 1; i >= 0; i--) {
    const r = rows[i];
    if (r.hours || !settled(r) || (i < first - 1 && rows[i + 1].date !== addDays(r.date, 1))) break;
    run++;
  }
  return run >= EMPTY_RUN_DAYS ? rows[first].date : "";
}

export async function refreshFootfallCache(env) {
  await ensureFootfallSchema(env);
  if (!env.DATAJAM_EMAIL || !env.DATAJAM_PASSWORD) return { calls: 0, skipped: "no Datajam login" };
  const today = todayLondon();
  const recentFrom = addDays(today, -29);
  const staleBefore = new Date(Date.now() - MIN_REFRESH_MIN * 60e3).toISOString();
  const refresh = [];    // [project, device, start, end, lastFetched]
  const backfill = [];   // [project, device, start, end]
  for (const n of await deviceNeeds(env)) {
    const rows = await cachedRows(env, n.project, n.device, n.from, today);
    const todo = datesToFetch(rows, n.from, today).filter((d) => d >= installedFrom(rows));
    const recent = todo.filter((d) => d >= recentFrom);
    const older = todo.filter((d) => d < recentFrom);
    if (n.running && recent.length) {
      const last = rows.filter((r) => r.date >= recentFrom).map((r) => r.fetched_at).sort().pop() || "";
      if (last < staleBefore) refresh.push([n.project, n.device, recent[0], today, last]);
    } else if (recent.length) {
      backfill.push([n.project, n.device, ...requestsFor(recent)[0]]);
    }
    for (const [s, e] of requestsFor(older)) backfill.push([n.project, n.device, s, e]);
  }
  refresh.sort((a, b) => a[4].localeCompare(b[4]));   // longest since last fetched first
  backfill.sort((a, b) => b[3].localeCompare(a[3]));  // newest gaps first
  // Take turns, so a small budget isn't all spent on refreshing while old days never fill in.
  const u = await usage(env);
  let turn = u.calls % 2;
  let calls = 0;
  const done = new Set();
  while (calls < MAX_AUTO_CALLS_PER_RUN && (refresh.length || backfill.length)) {
    const queue = (turn === 0 && refresh.length) || !backfill.length ? refresh : backfill;
    const [project, device, s, e] = queue.shift();
    turn = 1 - turn;
    const k = `${project}|${device}|${s}`;
    if (done.has(k)) continue;
    done.add(k);
    if (!(await canSpend(env, "auto"))) break;
    try {
      await fetchRange(env, "auto", project, device, s, e);
      calls++;
    } catch (err) {
      console.error(`footfall cache: ${device} ${s}..${e} failed: ${err.message}`);
      if (err.datajamLimit) break;
      calls++;
    }
  }
  return { calls, refresh_waiting: refresh.length, backfill_waiting: backfill.length };
}

// --------------------------------------------------------------------------- JamBox list / status
// GetDeviceInfo for a project, kept for DEVICE_INFO_EVERY_H hours (the JamBox online check and the
// Screens tab's JamBox list both use it). Returns null when it's stale and the budget says wait.
export async function deviceInfo(env, project, kind) {
  await ensureFootfallSchema(env);
  const key = `device-info:${project}`;
  const row = await env.DB.prepare("SELECT value, fetched_at FROM datajam_meta WHERE key=?").bind(key).first();
  const fresh = row && Date.now() - Date.parse(row.fetched_at) < DEVICE_INFO_EVERY_H * 3600e3;
  if (fresh) return { info: JSON.parse(row.value), fetched_at: row.fetched_at, fresh: true };
  if (!(await canSpend(env, kind))) return row ? { info: JSON.parse(row.value), fetched_at: row.fetched_at, fresh: false } : null;
  const info = await datajamCall(env, kind, "GetDeviceInfo", { project_name: project });
  const now = new Date().toISOString();
  await env.DB.prepare(`INSERT INTO datajam_meta (key, value, fetched_at) VALUES (?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, fetched_at=excluded.fetched_at`)
    .bind(key, JSON.stringify(info || {}), now).run();
  return { info, fetched_at: now, fresh: true };
}
