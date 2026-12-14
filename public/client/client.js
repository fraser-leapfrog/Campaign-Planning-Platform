// Client results page: password sign-in, then a live dashboard built from the stored numbers
// (GET /client/api/<token>). Uses the same maths as the PDF report (billboard/model.js), served
// via /client/lib so nothing else in the app is reachable from here.

import { buildModel, fmtInt, fmtHM, niceDate, chartGrain, groupDays, dateRuns, OPEN_END } from "./lib/model.js";
import { columnChart, chartTips } from "./lib/charts.js";

// leapfrogadvertising.com/reports/<slug> (what clients get) or /client/<slug> (The Pond preview).
const [, base, token] = location.pathname.match(/^\/(reports|client)\/([\w-]{4,64})$/) || [];
const API = `/${base}/api/${token}`;
const RELOAD_MS = 10 * 60e3;   // the numbers change about hourly; re-read the stored copy every 10 minutes

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const toDate = (s) => new Date(`${s}T00:00:00Z`);
const daysBetween = (a, b) => Math.round((toDate(b) - toDate(a)) / 86400000);
const addDays = (s, n) => { const d = toDate(s); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

let data = null;

function ago(isoTime) {
  const mins = Math.max(0, Math.round((Date.now() - Date.parse(isoTime)) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const h = Math.round(mins / 60);
  if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

function notice(title, text) {
  $("app").innerHTML = `<div class="notice"><h1>${esc(title)}</h1><p>${esc(text)}</p></div>`;
  $("top-right").innerHTML = "";
}

// ------------------------------------------------------------------ load / sign in
async function load() {
  if (!token) { notice("Link not found", "Please check the link you were sent."); return; }
  let res;
  try {
    res = await fetch(API, { cache: "no-store", credentials: "same-origin" });
  } catch (_) {
    if (!data) notice("Can't connect", "Please check your internet connection and try again.");
    return;
  }
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) { data = null; signIn(); return; }
  if (!res.ok) { data = null; notice("This link isn't active", body.error || "Please ask Leapfrog Advertising for a new link."); return; }
  const same = data && data.fetched_at === body.fetched_at && data.status === body.status && data.today === body.today
    && data.photo_v === body.photo_v;
  data = body;
  if (same) {   // nothing new: just refresh the "Updated … ago" line, don't redraw (keeps the scroll position)
    const upd = $("top-right").querySelector("div");
    if (upd && data.fetched_at) upd.textContent = `Updated ${ago(data.fetched_at)}`;
    return;
  }
  render();
}

function signIn(error = "") {
  $("foot").hidden = true;
  $("top-right").innerHTML = "";
  $("app").innerHTML = `
    <form class="signin" id="signin" autocomplete="on">
      <h1>Campaign results</h1>
      <p>Enter the password Leapfrog Advertising sent you to see your live results.</p>
      <label for="pw">Password</label>
      <input id="pw" name="password" type="password" autocomplete="current-password" required autofocus />
      <button class="btn" type="submit" id="pw-go">View results</button>
      <div class="err" id="pw-err" role="alert">${esc(error)}</div>
    </form>`;
  $("signin").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("pw-go");
    btn.disabled = true; btn.textContent = "Checking…"; $("pw-err").textContent = "";
    try {
      const res = await fetch(`${API}/login`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: $("pw").value }), credentials: "same-origin" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Something went wrong. Please try again.");
      await load();
    } catch (err) {
      btn.disabled = false; btn.textContent = "View results";
      $("pw-err").textContent = err.message;
      $("pw").select();
    }
  });
}

$("sign-out").addEventListener("click", async () => {
  try { await fetch(`${API}/logout`, { method: "POST", credentials: "same-origin" }); } catch (_) { /* ignore */ }
  data = null;
  signIn();
});

// ------------------------------------------------------------------ dashboard
function render() {
  const d = data;
  document.title = `${d.client_name} · Campaign results · Leapfrog Advertising`;
  $("foot").hidden = false;
  $("sign-out").hidden = !!d.open;
  if (d.open) $("foot-plays").innerHTML = "<strong>Plays</strong> and <strong>time on screen</strong> are based on the screen's playback schedule.";
  if ($("sign-out").previousSibling) $("sign-out").previousSibling.textContent = d.open ? "" : " · ";
  const ongoing = d.end_date === OPEN_END;   // no end date: the top shows no dates or progress bar
  const totalDays = daysBetween(d.start_date, d.end_date) + 1;
  const range = `${niceDate(d.start_date, { year: d.start_date.slice(0, 4) !== d.end_date.slice(0, 4) })} – ${niceDate(d.end_date)}`;
  const pill = d.status === "live" ? `<span class="pill live">Live</span>`
    : d.status === "complete" ? `<span class="pill final">Final results</span>` : `<span class="pill soon">Starting soon</span>`;
  $("top-right").innerHTML = `${pill}${d.fetched_at && d.status !== "upcoming"
    ? `<div style="margin-top:4px">Updated ${esc(ago(d.fetched_at))}</div>` : ""}`;

  const dayNo = Math.min(Math.max(daysBetween(d.start_date, d.today) + 1, 0), totalDays);
  const progress = ongoing ? "" : d.status === "upcoming"
    ? `<div class="progress"><div class="lbl" style="margin-top:0"><span>Starts ${esc(niceDate(d.start_date, { dow: true }))}</span>
        <span>${totalDays} days</span></div></div>`
    : `<div class="progress"><div class="bar"><i style="width:${(100 * dayNo / totalDays).toFixed(1)}%"></i></div>
        <div class="lbl"><span>${d.status === "complete" ? "Campaign complete" : `Day ${dayNo} of ${totalDays}`}</span>
        <span>${d.status === "complete" ? `${totalDays} days` : `${totalDays - dayNo} to go`}</span></div></div>`;
  // Billboards | Paid social, when the report has a Paid Socials client (?view=social is public/client/dash.html).
  const views = d.social ? `<nav class="views" aria-label="Results"><a href="${esc(token)}" aria-current="page">Billboards</a>
      <a href="${esc(token)}?view=social">Paid social</a></nav>` : "";
  const hero = `${views}<section class="hero">
      <p class="eyebrow">${d.status === "complete" ? "Final campaign results" : "Live campaign results"}</p>
      <h1>${esc(d.client_name)}</h1>
      ${ongoing ? "" : `<p class="dates">${esc(range)}</p>`}${progress}</section>`;
  const [fx, fy] = (d.photo_focus || [50, 50]).map(Number);
  const photo = d.has_photo ? `<div class="hero-photo"><img src="${API}/photo?v=${Number(d.photo_v) || 0}" alt="Your campaign on screen"
      loading="lazy" style="object-position:${fx}% ${fy}%"></div>` : "";

  if (d.status === "upcoming") {
    $("app").innerHTML = `${hero}${photo}<div class="card"><h2>Starting soon</h2>
      <p class="sub" style="margin:6px 0 4px">Your campaign goes live on ${esc(niceDate(d.start_date, { dow: true }))}. Live results
        appear here from the first day and update about every hour.</p></div>`;
    return;
  }
  if (d.pending) {
    $("app").innerHTML = `${hero}${photo}<div class="card"><h2>Your first numbers are on their way</h2>
      <p class="sub" style="margin:6px 0 4px">Results update about every hour. Please check back shortly.</p></div>`;
    return;
  }

  // Date range: the whole campaign by default; the viewer can pick a shorter one (kept across the 10-minute
  // re-reads). Everything below the range bar is worked out from the stored daily numbers for that range.
  const sel = resolveRange(d);
  $("app").innerHTML = `${hero}${photo}${rangeBar(d, sel)}<div id="range-body"></div>`;
  wireRangeBar(d);
  renderBody(d, sel);
}

// ------------------------------------------------------------------ date range
let rangeChoice = null;   // null = whole campaign, { last: 7 } = the last 7 days, { from, to } = picked dates

function resolveRange(d) {
  const first = d.start_date, last = d.through;
  const clamp = (x) => (x < first ? first : x > last ? last : x);
  if (rangeChoice && rangeChoice.last) return { from: clamp(addDays(last, -(rangeChoice.last - 1))), to: last, kind: `last${rangeChoice.last}` };
  if (rangeChoice && rangeChoice.from) {
    const from = clamp(rangeChoice.from), to = clamp(rangeChoice.to);
    if (from <= to && !(from === first && to === last)) return { from, to, kind: "custom" };
  }
  return { from: first, to: last, kind: "all" };
}

function rangeBar(d, sel) {
  const soFar = daysBetween(d.start_date, d.through) + 1;
  const chip = (kind, label) => `<button type="button" class="chip${sel.kind === kind ? " on" : ""}" data-range="${kind}"
      aria-pressed="${sel.kind === kind}">${label}</button>`;
  return `<div class="range" role="group" aria-label="Date range">
      <div class="chips">${chip("all", "Whole campaign")}${soFar > 7 ? chip("last7", "Last 7 days") : ""}${soFar > 30 ? chip("last30", "Last 30 days") : ""}</div>
      <div class="dates">
        <label>From <input type="date" id="r-from" aria-label="From" value="${esc(sel.from)}" min="${esc(d.start_date)}" max="${esc(d.through)}"></label>
        <label>To <input type="date" id="r-to" aria-label="To" value="${esc(sel.to)}" min="${esc(d.start_date)}" max="${esc(d.through)}"></label>
      </div></div>`;
}

function wireRangeBar(d) {
  const apply = () => {
    const sel = resolveRange(d);
    for (const b of document.querySelectorAll(".range .chip")) {
      b.classList.toggle("on", b.dataset.range === sel.kind);
      b.setAttribute("aria-pressed", String(b.dataset.range === sel.kind));
    }
    $("r-from").value = sel.from; $("r-to").value = sel.to;
    renderBody(d, sel);
  };
  for (const b of document.querySelectorAll(".range .chip")) {
    b.addEventListener("click", () => {
      const k = b.dataset.range;
      rangeChoice = k === "all" ? null : { last: Number(k.slice(4)) };
      apply();
    });
  }
  const onDate = (changed) => {
    let from = $("r-from").value, to = $("r-to").value;
    if (!from || !to) return;                       // half-typed date: wait
    if (from > to) { if (changed === "from") to = from; else from = to; }   // keep the range the right way round
    rangeChoice = { from, to };
    apply();
  };
  $("r-from").addEventListener("change", () => onDate("from"));
  $("r-to").addEventListener("change", () => onDate("to"));
}

// ------------------------------------------------------------------ the numbers for one range
function renderBody(d, sel) {
  const whole = sel.kind === "all";
  const { from, to } = sel;
  // The model starts at `from`, so the footfall go-live note only shows when tracking began inside the range.
  const campaign = { client_name: d.client_name, start_date: from, end_date: d.end_date, include_footfall: d.include_footfall };
  const plays = d.plays.filter((p) => p.date >= from && p.date <= to);
  const foot = d.footfall.filter((f) => f.date >= from && f.date <= to);
  const m = buildModel({ campaign, screens: d.screens, start: from, end: to, plays, footfall: foot });
  const t = m.totals();
  const days = m.byDay();
  const partial = d.partial_date && to === d.partial_date;
  const today = partial ? days[days.length - 1] : null;
  const footfall = d.include_footfall && t.impressions !== null;

  // A JamBox installed after the campaign started: say when footfall tracking went live.

  // Averages and the hourly pattern use complete days only (today is still counting).
  const completeEnd = partial ? addDays(to, -1) : to;

  // Footfall notes: tracking went live inside the range, and full days a tracker recorded nothing.
  // (the go-live line sits under the tiles; the offline line under the impressions chart, further down).
  const liveNote = footfall ? m.footfallLiveNote() : "";
  const trackingNote = liveNote ? `<p class="note">${esc(liveNote)}</p>` : "";
  const completeDays = days.filter((x) => x.date <= completeEnd);
  const avgPlays = completeDays.length ? completeDays.reduce((a, x) => a + x.plays, 0) / completeDays.length : null;
  const avgAirtime = completeDays.length ? completeDays.reduce((a, x) => a + x.airtime_s, 0) / completeDays.length : null;
  const acrossScreens = `across ${m.screens.length} screen${m.screens.length === 1 ? "" : "s"}`;

  const tiles = [`<div class="tile feature"><div class="v">${fmtInt(t.plays)}</div><div class="l">Plays</div>
      ${avgPlays !== null ? `<div class="s">${fmtInt(avgPlays)} a day on average</div>` : ""}
      ${whole && d.agreed_pct ? `<span class="badge">+${d.agreed_pct}% above agreed</span>` : ""}</div>`,
    `<div class="tile"><div class="v">${fmtHM(t.airtime_s)}</div><div class="l">Time on screen</div>
      ${avgAirtime !== null ? `<div class="s">${fmtHM(avgAirtime)} a day on average</div>` : ""}</div>`];
  if (footfall) {
    tiles.push(`<div class="tile"><div class="v">${fmtInt(t.impressions)}</div><div class="l">Potential impressions</div>
      <div class="s">based on footfall by each placement</div></div>`);
  }
  if (today) {
    tiles.push(`<div class="tile"><div class="v">${fmtInt(today.plays)}</div><div class="l">Plays today so far</div>
      <div class="s">${acrossScreens}</div></div>`);
  }

  // Charts are drawn at the card's real width so the labels stay readable on phones.
  // Whole campaign: bar size from the campaign's length. A picked range: from the range's own length.
  const grain = whole ? chartGrain(d.start_date, d.end_date === OPEN_END ? d.through : d.end_date, d.through) : chartGrain(from, to, to);
  const bars = grain === "day"
    ? days.map((x, i) => ({ label: niceDate(x.date, { year: false }), plays: x.plays, impressions: x.impressions || 0,
        part: partial && i === days.length - 1 }))
    : groupDays(days, grain, from, completeEnd);
  // "Footfall trackers offline on …" only when the impressions chart shows a 0 because of it: a day with nothing
  // from any tracker (daily bars), or a whole week of those (weekly bars). Not for monthly bars.
  let zeroDays = footfall && grain !== "month" ? m.footfallZeroDays(completeEnd) : [];
  if (grain === "week") {
    const zero = new Set(zeroDays);
    const weekOf = (x) => Math.floor(daysBetween(from, x) / 7);
    zeroDays = zeroDays.filter((x) => days.filter((y) => weekOf(y.date) === weekOf(x)).every((y) => zero.has(y.date)));
  }
  const offlineNote = zeroDays.length ? `<p class="note in-card">Footfall trackers offline on ${esc(dateRuns(zeroDays))}.</p>` : "";
  const per = grain === "day" ? "per day" : grain === "week" ? "per week" : "per month";
  const playsSub = grain === "day" ? "Every time your advert played"
    : grain === "week" ? "Every time your advert played, week by week" : "Every time your advert played, month by month";
  const impsSub = "Based on footfall by each placement";
  const key = bars.some((b) => b.part)
    ? `<div class="key"><span><i style="background:#510780"></i>Full ${grain}</span><span><i style="background:#c4a1e0"></i>${
        grain === "day" ? "Today so far" : `Part ${grain}`}</span></div>` : "";
  const dailyCards = `<div class="${footfall ? "grid2" : ""}">
      <div class="card"><h2>Plays ${per}</h2><p class="sub">${playsSub}</p><div class="chart" id="ch-plays"></div>${key}</div>
      ${footfall ? `<div class="card"><h2>Potential impressions ${per}</h2><p class="sub">${impsSub}</p><div class="chart" id="ch-imps"></div>${key}${offlineNote}</div>` : ""}
    </div>`;
  // The hourly pattern covers complete days since footfall tracking went live.
  const hourModel = footfall && completeDays.length ? buildModel({ campaign, screens: d.screens, start: from, end: completeEnd,
    plays: [], footfall: foot.filter((f) => f.date <= completeEnd) }) : null;
  const hourDays = hourModel ? hourModel.footfallDays() : 0;
  const hourlyCard = hourDays ? `<div class="card"><h2>When people are seeing your ads</h2>
      <p class="sub">Average potential impressions per hour of the day, over ${hourDays} full day${hourDays === 1 ? "" : "s"}</p>
      <div class="chart" id="ch-hours"></div></div>` : "";

  const byScreen = m.byScreen();
  const screenTable = `<div class="card"><h2>By screen</h2><p class="sub">Where your advert played</p><div class="table-wrap"><table>
      <thead><tr><th>Screen</th><th class="n">Plays</th><th class="n">Time on screen</th></tr></thead><tbody>
      ${byScreen.map((r) => `<tr><td class="name">${esc(r.screen)}${r.location && r.location !== r.screen ? `<span class="small">${esc(r.location)}</span>` : ""}</td>
        <td class="n">${fmtInt(r.plays)}</td><td class="n">${fmtHM(r.airtime_s)}</td></tr>`).join("")}
      </tbody></table></div></div>`;

  const art = new Map();
  for (const r of m.byArtworkScreen()) {
    const a = art.get(r.artwork) || { artwork: r.artwork, plays: 0, airtime_s: 0 };
    a.plays += r.plays; a.airtime_s += r.airtime_s;
    art.set(r.artwork, a);
  }
  const artRows = [...art.values()].sort((a, b) => b.plays - a.plays);
  const artTable = artRows.length ? `<div class="card"><h2>By artwork</h2><p class="sub">Each version of your advert</p><div class="table-wrap"><table>
      <thead><tr><th>Artwork</th><th class="n">Plays</th><th class="n">Time on screen</th></tr></thead><tbody>
      ${artRows.map((r) => `<tr><td class="name">${esc(r.artwork)}</td><td class="n">${fmtInt(r.plays)}</td><td class="n">${fmtHM(r.airtime_s)}</td></tr>`).join("")}
      </tbody></table></div></div>` : "";

  // Navori playlist reports: every ad in the playlist now (incl. ones that haven't played yet), then any taken out.
  const pl = d.playlist;
  const plTable = pl ? (() => {
    const now = pl.items || [];
    const nowNames = new Set(now.map((i) => i.name));
    const rows = [
      ...now.map((i) => ({ name: i.name, now: true, kind: i.type === "Video" ? "Video" : "Still", seconds: i.seconds,
        plays: (art.get(i.name) || {}).plays || 0, airtime_s: (art.get(i.name) || {}).airtime_s || 0 })),
      ...artRows.filter((r) => !nowNames.has(r.artwork)).map((r) => ({ name: r.artwork, now: false, plays: r.plays, airtime_s: r.airtime_s })),
    ];
    if (!rows.length) return "";
    return `<div class="card"><h2>Ads in ${esc(pl.name)}</h2>
      <p class="sub">${pl.items ? `${now.length} ad${now.length === 1 ? "" : "s"} in the playlist now, in loop order. New ads appear here as soon as they're added.` : "Every ad that has been in the playlist"}</p>
      <div class="table-wrap"><table>
      <thead><tr><th>Ad</th><th>Status</th><th class="n">Plays</th><th class="n">Time on screen</th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td class="name">${esc(r.name)}${r.kind ? `<span class="small">${esc(r.kind)}${r.seconds ? ` · ${r.seconds}s` : ""}</span>` : ""}</td>
        <td>${r.now ? (r.plays ? "Live" : "Live, not played yet in these dates") : "History"}</td>
        <td class="n">${fmtInt(r.plays)}</td><td class="n">${fmtHM(r.airtime_s)}</td></tr>`).join("")}
      </tbody></table></div></div>`;
  })() : "";

  $("range-body").innerHTML = `<div class="tiles">${tiles.join("")}</div>${trackingNote}${dailyCards}${hourlyCard}${screenTable}${pl ? plTable : artTable}`;

  drawCharts = () => {
    const labels = bars.map((b) => b.label);
    const partBars = bars.flatMap((b, i) => (b.part ? [i] : []));
    // Hover text for each bar: when it is ("Week from 1 Dec"), the number, and a note if the bar isn't complete.
    const when = (b) => grain === "week" ? `Week from ${b.label}` : b.label;
    const partNote = grain === "day" ? "today so far" : `part ${grain}`;
    const tipsFor = (values, unit) => bars.map((b, i) =>
      `<span>${esc(when(b))}${b.part ? ` · ${partNote}` : ""}</span><strong>${fmtInt(values[i])}</strong> ${unit}`);
    const draw = (id, values, title, unit) => {
      const el = $(id);
      if (!el) return;
      const width = Math.max(260, Math.round(el.clientWidth));
      const axisFont = width < 420 ? 11 : 12;
      const labelEvery = Math.max(1, Math.ceil(values.length / Math.max(3, Math.floor(width / (grain === "month" ? 48 : 70)))));   // month names are short
      el.innerHTML = columnChart(labels, values, { width, height: width < 420 ? 220 : 250, labelEvery, axisFont, title,
        partialIndex: partBars, tips: tipsFor(values, unit) });
      chartTips(el);
    };
    draw("ch-plays", bars.map((b) => b.plays), `Plays ${per}`, "plays");
    if (footfall) draw("ch-imps", bars.map((b) => b.impressions), `Potential impressions ${per}`, "potential impressions");
    const hoursEl = $("ch-hours");
    if (hoursEl) {
      const hourly = hourModel.hourlyProfile();
      const width = Math.max(260, Math.round(hoursEl.clientWidth));
      hoursEl.innerHTML = columnChart(hourly.map((h) => String(h.hour).padStart(2, "0")), hourly.map((h) => h.avg),
        { width, height: width < 420 ? 220 : 250, labelEvery: width < 520 ? 4 : 2, axisFont: width < 420 ? 11 : 12,
          title: "Average potential impressions per hour",
          tips: hourly.map((h) => `<span>${String(h.hour).padStart(2, "0")}:00 to ${String((h.hour + 1) % 24).padStart(2, "0")}:00</span>` +
            `<strong>${fmtInt(h.avg)}</strong> potential impressions on average`) });
      chartTips(hoursEl);
    }
  };
  drawCharts();
}

let drawCharts = () => {};
let resizeTimer = null;
window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => drawCharts(), 150); });

load();
setInterval(() => { if (data && document.visibilityState === "visible") load(); }, RELOAD_MS);
document.addEventListener("visibilitychange", () => { if (data && document.visibilityState === "visible") load(); });
