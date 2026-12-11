// Billboard Reporting: the numbers. Turns the raw rows from GET /api/billboard/campaigns/:id/data
// into the totals and breakdowns used by the tab and the PDF report.
// (Port of campaign_data.py from the local Python tool; same definitions, same results.)
//
//   Plays / time played    Navori ImpressionCount / TotalDuration for the campaign's artworks
//   Potential impressions  Datajam Impression totals, whole day, each JamBox counted once
//   Agreed plays           sum of each screen's weekly rate for the package, x days / 7
//                          (screens without a rate are left out of agreed AND delivered)

const toDate = (s) => new Date(`${s}T00:00:00Z`);
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (s, n) => { const d = toDate(s); d.setUTCDate(d.getUTCDate() + n); return iso(d); };

export function buildModel(raw) {
  const { campaign, screens, start, end, plays, footfall } = raw;
  const days = [];
  for (let d = start; d <= end; d = addDays(d, 1)) days.push(d);
  const screenById = Object.fromEntries(screens.map((s) => [s.id, s]));
  const includeFootfall = !!campaign.include_footfall;

  // device|date -> whole-day impressions
  const daily = new Map();
  for (const f of footfall) daily.set(`${f.device}|${f.date}`, f.hours.reduce((a, b) => a + b, 0));

  // When each JamBox went live: its first day with any footfall. Before that Datajam sends nothing, or
  // all-zero days, so a sensor installed after the campaign started must not count those days in averages.
  const liveFrom = new Map();
  for (const f of footfall) {
    if (f.hours.some((v) => v > 0) && (!liveFrom.has(f.device) || f.date < liveFrom.get(f.device))) liveFrom.set(f.device, f.date);
  }
  // Days each JamBox recorded something. A day after go-live with nothing (missing, or all zeros) means the
  // tracker was offline: it's left out of averages and listed by footfallOfflineNote().
  const tracked = new Map();
  for (const f of footfall) {
    if (!f.hours.some((v) => v > 0)) continue;
    if (!tracked.has(f.device)) tracked.set(f.device, new Set());
    tracked.get(f.device).add(f.date);
  }
  const liveDays = (dev) => (tracked.has(dev) ? days.filter((d) => tracked.get(dev).has(d)).length : 0);

  const sum = (rows, k) => rows.reduce((a, r) => a + r[k], 0);
  const impressions = (scr, ds) => {
    if (!includeFootfall) return null;
    const devices = [...new Set(scr.filter((s) => s.datajam_device).map((s) => s.datajam_device))];
    if (!devices.length) return null;
    let t = 0;
    for (const dev of devices) for (const d of ds) t += daily.get(`${dev}|${d}`) || 0;
    return t;
  };

  const m = {
    campaign, screens, start, end, days, includeFootfall, warnings: raw.warnings || [], fetchedAt: raw.fetched_at,
    isComplete: end >= campaign.end_date,

    totals() {
      return { plays: sum(plays, "plays"), airtime_s: sum(plays, "airtime_s"), impressions: impressions(screens, days),
        screens: screens.length, days: days.length };
    },

    byScreen() {
      return screens.map((s) => {
        const mine = plays.filter((p) => p.screen_id === s.id);
        return { screen: s.name, location: s.location, plays: sum(mine, "plays"), airtime_s: sum(mine, "airtime_s"),
          impressions: impressions([s], days) };
      });
    },

    // One row per artwork per screen: the "Content / Location" table.
    byArtworkScreen() {
      const order = Object.fromEntries(screens.map((s, i) => [s.id, i]));
      const t = new Map();
      for (const p of plays) {
        const k = `${p.artwork}\u0000${p.screen_id}`;
        const v = t.get(k) || { artwork: p.artwork, screen_id: p.screen_id, plays: 0, airtime_s: 0 };
        v.plays += p.plays; v.airtime_s += p.airtime_s;
        t.set(k, v);
      }
      return [...t.values()]
        .sort((a, b) => a.artwork.toLowerCase().localeCompare(b.artwork.toLowerCase()) || order[a.screen_id] - order[b.screen_id])
        .map((r) => ({ ...r, screen: screenById[r.screen_id].name, location: screenById[r.screen_id].location }));
    },

    impressionsByLocation() {
      if (!includeFootfall) return [];
      const groups = new Map();
      for (const s of screens) {
        if (!s.datajam_device) continue;
        if (!groups.has(s.datajam_device)) groups.set(s.datajam_device, []);
        groups.get(s.datajam_device).push(s);
      }
      return [...groups.entries()].map(([device, scr]) => ({
        device, location: scr[0].location || scr[0].name, screens: scr.map((s) => s.name),
        impressions: impressions(scr, days) || 0,
      })).sort((a, b) => b.impressions - a.impressions);
    },

    // Per day for all screens, or just the given ones (the "split by screen" pages).
    byDay(scr = screens) {
      const ids = new Set(scr.map((s) => s.id));
      return days.map((d) => {
        const mine = plays.filter((p) => p.date === d && ids.has(p.screen_id));
        return { date: d, plays: sum(mine, "plays"), airtime_s: sum(mine, "airtime_s"), impressions: impressions(scr, [d]) };
      });
    },

    // Screens grouped by the footfall sensor (JamBox) they share, e.g. WMC North/Middle/South.
    footfallGroups() {
      if (!includeFootfall) return [];
      const groups = new Map();
      for (const s of screens) {
        if (!s.datajam_device) continue;
        if (!groups.has(s.datajam_device)) groups.set(s.datajam_device, []);
        groups.get(s.datajam_device).push(s);
      }
      return [...groups.entries()].map(([device, scr]) => ({ device, location: scr[0].location || scr[0].name, screens: scr }));
    },

    byScreenDay() {
      const out = [];
      for (const s of screens) {
        for (const d of days) {
          const mine = plays.filter((p) => p.screen_id === s.id && p.date === d);
          out.push({ screen: s.name, location: s.location, date: d, plays: sum(mine, "plays"),
            airtime_s: sum(mine, "airtime_s"), impressions: impressions([s], [d]) });
        }
      }
      return out;
    },

    // Average impressions per hour of the day. Each JamBox is averaged over the days since it went live.
    hourlyProfile(scr = screens) {
      const devices = new Set(scr.filter((s) => s.datajam_device).map((s) => s.datajam_device));
      const per = Array(24).fill(0);
      for (const f of footfall) {
        if (devices.has(f.device) && f.date >= (liveFrom.get(f.device) || "9999")) {
          f.hours.forEach((v, h) => { per[h] += v / liveDays(f.device); });
        }
      }
      return per.map((v, h) => ({ hour: h, avg: v }));
    },

    // Average impressions per day for these screens' JamBoxes, each over the days since it went live.
    dailyImpressionsAvg(scr = screens) {
      const devices = [...new Set(scr.filter((s) => s.datajam_device).map((s) => s.datajam_device))];
      let avg = 0;
      for (const dev of devices) if (liveDays(dev)) avg += impressions([{ datajam_device: dev }], days) / liveDays(dev);
      return avg;
    },

    // Days counted in the averages above (from the earliest go-live among these screens' JamBoxes).
    footfallDays(scr = screens) {
      const devices = scr.filter((s) => s.datajam_device).map((s) => s.datajam_device);
      return Math.max(0, ...devices.map(liveDays));
    },

    // JamBoxes that went live after the campaign started: [{ location, date }], earliest first.
    lateFootfall() {
      return m.footfallGroups().filter((g) => liveFrom.has(g.device) && liveFrom.get(g.device) > campaign.start_date)
        .map((g) => ({ location: g.location, date: liveFrom.get(g.device) })).sort((a, b) => a.date.localeCompare(b.date));
    },

    // Full days (up to lastFull) that a live JamBox recorded nothing: [{ location, dates }], per JamBox.
    offlineFootfall(lastFull = end) {
      return m.footfallGroups().filter((g) => liveFrom.has(g.device)).map((g) => ({
        location: g.location,
        dates: days.filter((d) => d >= liveFrom.get(g.device) && d <= lastFull && !tracked.get(g.device).has(d)),
      })).filter((x) => x.dates.length);
    },

    // "Footfall trackers offline on 3 Nov and 12–14 Nov." When locations differ, each gets its name in brackets:
    // "… on 3–5 Nov (Quadrant Shopping Centre); 10 Nov (Parc Tawe Retail Park)." Or "" when none were offline.
    footfallOfflineNote(lastFull = end) {
      const off = m.offlineFootfall(lastFull);
      if (!off.length) return "";
      const all = m.footfallGroups().filter((g) => liveFrom.has(g.device)).length;
      const same = off.length === all && off.every((x) => x.dates.join() === off[0].dates.join());
      if (same || all === 1) return `Footfall trackers offline on ${dateRuns(off[0].dates)}.`;
      return `Footfall trackers offline on ${off.map((x) => `${dateRuns(x.dates)} (${x.location})`).join("; ")}.`;
    },

    // The line for client pages and the PDF, or "" when every JamBox was live from the start.
    footfallLiveNote() {
      const late = m.lateFootfall();
      if (!late.length) return "";
      const dates = [...new Set(late.map((x) => x.date))];
      const when = dates.length === 1 ? longDate(dates[0])
        : late.map((x) => `${longDate(x.date)} at ${x.location}`).join(", ").replace(/, ([^,]*)$/, " and $1");
      return `Footfall tracking became live on ${when}, so this report only includes footfall tracking since then.`;
    },

    // Agreed figures for the client-facing report and CSV: null when "Show agreed plays" is off.
    agreedForReport() {
      if (campaign.show_agreed === false) return null;
      const avd = m.agreedVsDelivered();
      if (!avd) return null;
      const h = m.headlineRatio();
      return { ...avd, ratio: h.ratio, launchExcluded: h.launchExcluded, launchDate: h.launchDate };
    },

    // Delivered vs agreed for the "+X% above agreed" / "Y% of agreed" headline (PDF, client page,
    // numbers panel), leaving out a part-day launch (agreedPercent below). The agreed line and the
    // per-location table still use every day.
    headlineRatio() {
      const avd = m.agreedVsDelivered();
      if (!avd) return null;
      const adj = agreedPercent({ campaign: { ...campaign, show_agreed: true }, screens, plays, last: end });
      return adj.launchExcluded && adj.ratio
        ? { ratio: adj.ratio, launchExcluded: true, launchDate: campaign.start_date }
        : { ratio: avd.ratio, launchExcluded: false, launchDate: null };
    },

    agreedVsDelivered() {
      const sov = campaign.share_of_voice;
      if (!sov) return null;
      const key = sov === "1/6" ? "agreed_week_1_6" : "agreed_week_1_18";
      const rated = screens.filter((s) => s[key]);
      if (!rated.length) return null;
      const delivered = new Map();
      for (const p of plays) delivered.set(p.screen_id, (delivered.get(p.screen_id) || 0) + p.plays);
      const groups = new Map();
      for (const s of rated) {
        const loc = s.location || s.name;
        if (!groups.has(loc)) groups.set(loc, []);
        groups.get(loc).push(s);
      }
      const locations = [...groups.entries()].map(([location, scr]) => {
        const weekly = scr.reduce((a, s) => a + s[key], 0);
        const agreed = weekly * days.length / 7;
        const del = scr.reduce((a, s) => a + (delivered.get(s.id) || 0), 0);
        return { location, screens: scr.map((s) => s.name), weekly, agreed, delivered: del, ratio: agreed ? del / agreed : null };
      });
      const weekly = locations.reduce((a, r) => a + r.weekly, 0);
      const agreed = locations.reduce((a, r) => a + r.agreed, 0);
      const del = locations.reduce((a, r) => a + r.delivered, 0);
      return { package: sov, weekly, agreed, delivered: del, ratio: agreed ? del / agreed : null,
        missing: screens.filter((s) => !s[key]).map((s) => s.name), locations, key };
    },
  };
  return m;
}

// ------------------------------------------------------------------ formatting
export const fmtInt = (v) => (v === null || v === undefined ? "–" : Math.round(v).toLocaleString("en-GB"));

export function fmtHMS(seconds) {   // '22h 58m 47s' (table rows), like the existing report
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const p = (n) => String(n).padStart(2, "0");
  return h ? `${h}h ${p(m)}m ${p(sec)}s` : `${m}m ${p(sec)}s`;
}

export function fmtHM(seconds) {    // '68h 30m' (tiles)
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h.toLocaleString("en-GB")}h ${String(m).padStart(2, "0")}m` : `${m}m ${String(s % 60).padStart(2, "0")}s`;
}

const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September",
  "October", "November", "December"];
const MONTHS = MONTHS_LONG.map((x) => x.slice(0, 3));
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const addMonths = (s, n) => { const d = toDate(s); d.setUTCMonth(d.getUTCMonth() + n); return iso(d); };
const daysBetween = (a, b) => Math.round((toDate(b) - toDate(a)) / 86400000);

// Charts (client page and PDF): long campaigns get fewer, bigger bars: weekly once the campaign runs 3 months or more (judged on the whole
// campaign, start to end date), monthly at 6 months or more. A monthly campaign stays weekly until it has 3 months
// of numbers (start to `through`), so its first months aren't just one or two bars.
export function chartGrain(start, end, through) {
  if (end >= addMonths(start, 6) && through >= addMonths(start, 3)) return "month";
  return end >= addMonths(start, 3) ? "week" : "day";
}

// Adds the days up into weeks (7-day blocks from the start date, labelled with their first day) or calendar
// months. A bar is "part" when some of its days are still to come, or fall outside the campaign.
export function groupDays(days, grain, start, completeEnd) {
  const groups = new Map();
  for (const x of days) {
    let key, first, size;
    if (grain === "week") {
      first = addDays(start, Math.floor(daysBetween(start, x.date) / 7) * 7);
      key = first; size = 7;
    } else {
      key = x.date.slice(0, 7); first = `${key}-01`;
      size = daysBetween(first, addMonths(first, 1));
    }
    const g = groups.get(key) || { first, size, plays: 0, impressions: 0, done: 0 };
    g.plays += x.plays; g.impressions += x.impressions || 0;
    if (x.date <= completeEnd) g.done += 1;
    groups.set(key, g);
  }
  const list = [...groups.values()];
  return list.map((g, i) => ({
    label: grain === "week" ? niceDate(g.first, { year: false })
      : `${MONTHS[+g.first.slice(5, 7) - 1]}${i === 0 || g.first.slice(5, 7) === "01" ? ` ${g.first.slice(0, 4)}` : ""}`,
    plays: g.plays, impressions: g.impressions, part: g.done < g.size,
  }));
}

// "a", "a and b", "a, b and c"
function listText(items) {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

// Sorted ISO dates as short runs: "3 Nov", "12–14 Nov", "30 Nov – 2 Dec", joined like a list.
function dateRuns(dates) {
  const runs = [];
  for (const d of [...dates].sort()) {
    const last = runs[runs.length - 1];
    if (last && addDays(last[1], 1) === d) last[1] = d; else runs.push([d, d]);
  }
  return listText(runs.map(([a, b]) => {
    if (a === b) return niceDate(a, { year: false });
    if (a.slice(0, 7) === b.slice(0, 7)) return `${toDate(a).getUTCDate()}–${niceDate(b, { year: false })}`;
    return `${niceDate(a, { year: false })} – ${niceDate(b, { year: false })}`;
  }));
}

export function niceDate(s, { year = true, dow = false } = {}) {
  const d = toDate(s);
  return `${dow ? DOW[d.getUTCDay()] + " " : ""}${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${year ? " " + d.getUTCFullYear() : ""}`;
}

export function longDate(s) {   // '30 November 2026'
  const d = toDate(s);
  return `${d.getUTCDate()} ${MONTHS_LONG[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

export function periodParts(a, b) {   // {dates: 'October 24 - October 31', year: '2026'}
  const da = toDate(a), db = toDate(b);
  const md = (d) => `${MONTHS_LONG[d.getUTCMonth()]} ${d.getUTCDate()}`;
  return {
    dates: a === b ? md(da) : `${md(da)} - ${md(db)}`,
    year: da.getUTCFullYear() === db.getUTCFullYear() ? String(da.getUTCFullYear()) : `${da.getUTCFullYear()} - ${db.getUTCFullYear()}`,
  };
}

export function versusText(ratio) {
  if (ratio === null || ratio === undefined) return "";
  // "Above" is rounded down, like the client page, so the two always match and never overstate.
  return ratio >= 1 ? `+${Math.floor((ratio - 1) * 100 + 1e-9)}% above agreed` : `${Math.round(ratio * 100)}% of agreed`;
}

export function reportBasename(model) {
  const slug = (s) => String(s).replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "") || "x";
  return `${slug(model.campaign.client_name)}_Campaign-Report_${model.start}_to_${model.end}${model.isComplete ? "" : "_interim"}`;
}

// ------------------------------------------------------------------ client page: "+X% above agreed"
// A launch day counts as a part day when its plays (on screens with an agreed rate) are under this
// share of a normal day: the average of the complete days after it, or the agreed daily rate if
// there are none yet. Navori doesn't say what time the ads started, so this is how we spot it.
export const PARTIAL_LAUNCH_SHARE = 0.6;

// Agreed vs delivered for the client page, over complete days up to `last`, leaving out a part-day
// launch. Returns { pct, ratio, from, launchExcluded }; pct is rounded down and null unless above agreed.
export function agreedPercent({ campaign, screens, plays, last }) {
  const none = { pct: null, ratio: null, from: campaign.start_date, launchExcluded: false };
  const sov = campaign.share_of_voice;
  if (campaign.show_agreed === false || !sov || last < campaign.start_date) return none;
  const key = sov === "1/6" ? "agreed_week_1_6" : "agreed_week_1_18";
  const rated = new Set(screens.filter((s) => s[key]).map((s) => s.id));
  if (!rated.size) return none;
  const perDay = new Map();
  for (const p of plays) {
    if (rated.has(p.screen_id) && p.date >= campaign.start_date && p.date <= last) perDay.set(p.date, (perDay.get(p.date) || 0) + p.plays);
  }
  const start = campaign.start_date;
  const later = [];
  for (let d = addDays(start, 1); d <= last; d = addDays(d, 1)) later.push(perDay.get(d) || 0);
  const agreedDay = screens.filter((s) => s[key]).reduce((a, s) => a + s[key], 0) / 7;
  const normal = later.length ? later.reduce((a, b) => a + b, 0) / later.length : agreedDay;
  const launchExcluded = (perDay.get(start) || 0) < PARTIAL_LAUNCH_SHARE * normal;
  const from = launchExcluded ? addDays(start, 1) : start;
  if (last < from) return { ...none, from, launchExcluded };
  const avd = buildModel({ campaign, screens, start: from, end: last,
    plays: plays.filter((p) => p.date >= from && p.date <= last), footfall: [] }).agreedVsDelivered();
  const ratio = avd && avd.ratio;
  const pct = ratio && ratio > 1 ? Math.floor((ratio - 1) * 100 + 1e-9) : null;   // 1e-9: 1.29 -> 29, not 28
  return { pct: pct >= 1 ? pct : null, ratio, from, launchExcluded };
}

// ------------------------------------------------------------------ CSV
const csvCell = (v) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const toCsv = (rows) => rows.map((r) => r.map(csvCell).join(",")).join("\n") + "\n";

export function summaryCsv(model) {
  const sov = model.agreedForReport() ? model.campaign.share_of_voice : "";   // no agreed column when switched off
  const key = sov === "1/6" ? "agreed_week_1_6" : "agreed_week_1_18";
  const rate = Object.fromEntries(model.screens.map((s) => [s.name, sov ? s[key] : null]));
  const head = ["client", "screen", "location", "date"];
  if (sov) head.push(`agreed_plays_${sov.replace("/", "_")}`);
  head.push("delivered_plays", "time_played_seconds");
  if (model.includeFootfall) head.push("potential_impressions");
  const rows = [head];
  for (const r of model.byScreenDay()) {
    const row = [model.campaign.client_name, r.screen, r.location, r.date];
    if (sov) row.push(rate[r.screen] ? Math.round((rate[r.screen] / 7) * 10) / 10 : "");
    row.push(r.plays, Math.round(r.airtime_s));
    if (model.includeFootfall) row.push(r.impressions === null ? "" : Math.round(r.impressions));
    rows.push(row);
  }
  return toCsv(rows);
}

export function playsCsv(raw) {
  const names = Object.fromEntries(raw.screens.map((s) => [s.id, s.name]));
  return toCsv([["screen", "date", "artwork", "plays", "time_played_seconds"],
    ...raw.plays.map((p) => [names[p.screen_id], p.date, p.artwork, p.plays, Math.round(p.airtime_s)])]);
}

export function footfallCsv(raw) {
  return toCsv([["jambox", "date", "hour", "impressions"],
    ...raw.footfall.flatMap((f) => f.hours.map((v, h) => [f.device, f.date, h, v]))]);
}

export function download(filename, text, type = "text/csv") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
