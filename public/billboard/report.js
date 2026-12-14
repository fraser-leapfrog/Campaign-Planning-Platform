// Builds the client report (16:9 slides copied from Leapfrog's Google Slides report) in the browser.
// Open as /billboard/report.html?id=<campaign id>&through=<YYYY-MM-DD>. "Save as PDF" uses the
// browser's print-to-PDF (Chrome/Edge), so the output is the same Chromium rendering as the local tool.

import { buildModel, fmtInt, fmtHM, fmtHMS, periodParts, versusText, reportBasename, niceDate, longDate, chartGrain, groupDays, OPEN_END } from "./model.js";
import { columnChart } from "./charts.js";

const ROWS_FIRST_SLIDE = 8;    // table rows under the tiles on the detail slide
const ROWS_PER_SLIDE = 12;     // table rows on a continuation slide

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const $ = (id) => document.getElementById(id);

function header(title, big = false) {
  return `<div class="brand-tag">LEAPFROG ADVERTISING</div><div class="report-tag">CAMPAIGN REPORT</div>
    <h1 class="title${big ? " big" : ""}">${esc(title)}</h1><div class="rule"></div>`;
}

// Every table cell (headers included, on every slide of the table) uses one text size: the biggest
// that fits the longest content name on one line. Measured once the fonts have loaded.
const TABLE_SIZES_PT = [10, 9.5, 9, 8.5, 8, 7.5];
function fitTableText() {
  const tables = [...document.querySelectorAll("table.perf")];
  if (!tables.length) return;
  const names = tables.flatMap((t) => [...t.querySelectorAll("td:first-child")]);
  for (const size of TABLE_SIZES_PT) {
    for (const t of tables) t.style.fontSize = `${size}pt`;
    if (names.every((td) => td.scrollWidth <= td.clientWidth)) return;
  }
}

function perfTable(rows) {
  return `<table class="perf"><colgroup><col class="c1"><col class="c2"><col class="c3"><col class="c4"></colgroup>
    <thead><tr><th>Content</th><th>Location</th><th>Total Plays</th><th>Total Time Played</th></tr></thead><tbody>
    ${rows.map((r) => `<tr><td>${esc(r.artwork)}</td><td>${esc(r.screen)}</td>
      <td>${fmtInt(r.plays)}</td><td>${fmtHMS(r.airtime_s)}</td></tr>`).join("")}</tbody></table>`;
}

function buildSlides(model, photo, focus = [50, 50]) {
  const c = model.campaign;
  const t = model.totals();
  const footfall = model.includeFootfall && t.impressions !== null;
  const avd = model.agreedForReport();   // null when "Show agreed plays" is off for this campaign
  const agreed = avd && { agreed: fmtInt(avd.agreed), weekly: fmtInt(avd.weekly), pkg: avd.package, versus: versusText(avd.ratio) };
  const out = [];

  // ---- slide 1: headline (impressions per location, or delivered plays per screen when footfall is off)
  let headline;
  if (footfall) {
    headline = { value: fmtInt(t.impressions), label: "Potential Impressions", source: "Datajam",
      rows: model.impressionsByLocation().map((r) => ({ value: fmtInt(r.impressions), name: r.location })) };
  } else {
    headline = { value: fmtInt(t.plays), label: agreed ? "Delivered Plays" : "Total Plays", source: "Navori proof-of-play",
      rows: model.byScreen().map((r) => ({ value: fmtInt(r.plays), name: r.screen })),
      sub: agreed ? agreed.versus : "" };   // e.g. "+80% above agreed" (no agreed figure on the report)
  }
  headline.rows = headline.rows.slice(0, 4);
  out.push(`<div class="slide cover${photo ? "" : " nophoto"}">
    ${header(`${c.client_name} | Campaign Ads Report`, true)}
    ${photo ? `<div class="photo" style="background-image:url('${photo}'); background-position:${Number(focus[0])}% ${Number(focus[1])}%"></div>` : ""}
    <div class="headline"><div class="num">${headline.value}</div><div class="label">${esc(headline.label)}</div>
      ${headline.sub ? `<div class="sub">${esc(headline.sub)}</div>` : ""}</div>
    <div class="locations${headline.rows.length > 3 ? " compact" : ""}${footfall && model.footfallLiveNote() ? " has-note" : ""}">
      ${headline.rows.map((r) => `<div class="loc"><div class="n">${r.value}</div><div class="name">${esc(r.name)}</div></div>`).join("")}
      ${footfall && model.footfallLiveNote() ? `<div class="track-note">${esc(model.footfallLiveNote())}</div>` : ""}
    </div>
    <div class="source">Source: ${esc(headline.source)}</div>
    <div class="logo"><img src="/billboard/logo.png" alt="Leapfrog Advertising"></div>
  </div>`);

  // ---- slide 2+: performance detail
  const period = periodParts(model.start, model.end);
  const note = model.isComplete ? "" : c.end_date === OPEN_END ? "Interim report. The campaign is ongoing."
    : `Interim report. The campaign runs until ${longDate(c.end_date)}.`;
  let rows = model.byArtworkScreen();
  if (!rows.length) rows = [{ artwork: "No plays found", screen: "", plays: 0, airtime_s: 0 }];
  const pages = [rows.slice(0, ROWS_FIRST_SLIDE)];
  for (let i = ROWS_FIRST_SLIDE; i < rows.length; i += ROWS_PER_SLIDE) pages.push(rows.slice(i, i + ROWS_PER_SLIDE));
  out.push(`<div class="slide detail">${header("Campaign Performance Detail")}
    <div class="boxes n3">
      ${agreed ? `<div class="tile delivered"><div class="num">${fmtInt(t.plays)}</div><div class="label">Delivered Plays</div>
          <div class="sub strong">${esc(agreed.versus)}</div></div>`
      : `<div class="tile"><div class="num">${fmtInt(t.plays)}</div><div class="label">Total Plays</div></div>`}
      <div class="tile"><div class="num">${fmtHM(t.airtime_s)}</div><div class="label">Total Time Played</div></div>
      <div class="period"><div class="label">Reporting Period</div><div class="dates">${esc(period.dates)}</div>
        <div class="year">${esc(period.year)}</div>${note ? `<div class="note">${esc(note)}</div>` : ""}</div>
    </div>
    ${perfTable(pages[0])}</div>`);
  for (const p of pages.slice(1)) {
    out.push(`<div class="slide continued">${header("Campaign Performance Detail (continued)")}${perfTable(p)}</div>`);
  }

  // ---- optional extra slides: daily performance + footfall by time of day, either for the whole
  // campaign or (split_by_screen) one daily page per screen and one time-of-day page per footfall
  // sensor. Screens that share a sensor (e.g. WMC North/Middle/South) share one time-of-day page.
  if (c.include_extra_pages) {
    const showLine = avd && c.show_agreed_line !== false;   // per-campaign toggle
    if (c.split_by_screen) {
      for (const s of model.screens) {
        const rate = showLine ? s[avd.key] : null;   // this screen's agreed plays per week
        out.push(dailySlide(model, `${PERF_TITLE[chartGrain(c.start_date, c.end_date === OPEN_END ? model.end : c.end_date, model.end)]}: ${s.name}`, model.byDay([s]),
          footfall && !!s.datajam_device, rate ? rate / 7 : null));
      }
      if (footfall) for (const g of model.footfallGroups()) {
        out.push(timeOfDaySlide(model, `Footfall by Time of Day: ${g.location}`, g.screens));
      }
    } else {
      out.push(dailySlide(model, PERF_TITLE[chartGrain(c.start_date, c.end_date === OPEN_END ? model.end : c.end_date, model.end)], model.byDay(), footfall,
        showLine ? avd.weekly / 7 : null));
      if (footfall) out.push(timeOfDaySlide(model, "Footfall by Time of Day", model.screens));
    }
  }
  return out.join("\n");
}

// Page 3: plays per day (with the optional agreed line), plus impressions per day when footfall is on.
// Long campaigns use weekly or monthly bars, by the same rule as the client page (chartGrain in model.js).
// Weeks and months the report only partly covers are drawn lighter.
const PERF_TITLE = { day: "Daily Performance", week: "Weekly Performance", month: "Monthly Performance" };
const DAYS_PER = { day: 1, week: 7, month: 365.25 / 12 };
function dailySlide(model, title, days, footfall, agreedDay) {
    const c = model.campaign;
    const grain = chartGrain(c.start_date, c.end_date === OPEN_END ? model.end : c.end_date, model.end);
    const bars = grain === "day"
      ? days.map((d) => ({ label: niceDate(d.date, { year: false }), plays: d.plays, impressions: d.impressions || 0, part: false }))
      : groupDays(days, grain, c.start_date, model.end);
    const part = bars.flatMap((b, i) => (b.part ? [i] : []));
    const per = `per ${grain}`;
    const agreed = agreedDay ? agreedDay * DAYS_PER[grain] : null;   // a month's line is an average-length month
    const labelEvery = Math.max(1, Math.ceil(bars.length / (footfall ? 8 : 14)));
    const labels = bars.map((b) => b.label);
    const w = footfall ? 536 : 1130;
    const key = (agreed ? `<span class="ref-key"><i></i>Agreed: ${fmtInt(agreed)} ${per}</span>` : "") +
      (part.length ? `<span class="ref-key part"><i></i>Part ${grain}</span>` : "");
    const playsChart = columnChart(labels, bars.map((b) => b.plays), { width: w, height: 440, labelEvery, axisFont: 14,
      refValue: agreed, title: `Plays ${per}`, partialIndex: part });
    return `<div class="slide">${header(title)}
      ${footfall
        ? `<div class="panel left"><div class="cap">Plays ${per}${key}</div>${playsChart}</div>
           <div class="panel right"><div class="cap">Potential impressions ${per}${part.length ? `<span class="ref-key part"><i></i>Part ${grain}</span>` : ""}</div>
           ${columnChart(labels, bars.map((b) => b.impressions), { width: w, height: 440, labelEvery, axisFont: 14,
             title: `Potential impressions ${per}`, partialIndex: part })}</div>`
        : `<div class="panel full"><div class="cap">Plays ${per}${key}</div>${playsChart}</div>`}
      <div class="foot-source">Source: Navori${footfall ? " (plays), Datajam (impressions)" : ""}</div></div>`;
}

// Page 4: average impressions per hour, busiest hour/day, daily average, for the given screens' sensors.
function timeOfDaySlide(model, title, screens) {
      const days = model.byDay(screens);
      const hourly = model.hourlyProfile(screens);
      const peakH = hourly.reduce((a, b) => (b.avg > a.avg ? b : a));
      const peakD = days.reduce((a, b) => ((b.impressions || 0) > (a.impressions || 0) ? b : a));
      return `<div class="slide">${header(title)}
        <div class="panel wide"><div class="cap">Average potential impressions per hour</div>
          ${columnChart(hourly.map((h) => String(h.hour).padStart(2, "0")), hourly.map((h) => h.avg),
            { width: 790, height: 440, labelEvery: 2, axisFont: 14, title: "Average impressions per hour" })}</div>
        <div class="side" style="top:120pt">
          <div class="tile"><div class="num">${String(peakH.hour).padStart(2, "0")}:00</div><div class="label">Busiest hour</div>
            <div class="sub">${fmtInt(peakH.avg)} impressions on an average day</div></div>
          <div class="tile"><div class="num">${esc(niceDate(peakD.date, { year: false, dow: true }))}</div><div class="label">Busiest day</div>
            <div class="sub">${fmtInt(peakD.impressions)} impressions</div></div>
          <div class="tile"><div class="num">${fmtInt(model.dailyImpressionsAvg(screens))}</div><div class="label">Daily average</div>
            <div class="sub">potential impressions per day</div></div>
        </div>
        <div class="foot-source">Source: Datajam</div></div>`;
}

async function main() {
  const params = new URLSearchParams(location.search);
  const id = params.get("id");
  const through = params.get("through") || "";
  if (!id) throw new Error("No campaign given.");
  const [dataRes, photoRes] = await Promise.all([
    fetch(`/api/billboard/campaigns/${encodeURIComponent(id)}/data?through=${encodeURIComponent(through)}`),
    fetch(`/api/billboard/campaigns/${encodeURIComponent(id)}/photo`),
  ]);
  const raw = await dataRes.json();
  if (!dataRes.ok) throw new Error(raw.error || `HTTP ${dataRes.status}`);
  const photoJson = photoRes.ok ? await photoRes.json() : null;
  const photo = photoJson ? photoJson.data_url : null;
  const focus = photoJson ? [photoJson.focus_x ?? 50, photoJson.focus_y ?? 50] : [50, 50];
  const model = buildModel(raw);

  $("slides").innerHTML = buildSlides(model, photo, focus);
  // On screen, shrink the 1280px-wide slides to fit narrow windows (printing ignores this).
  const fit = () => { $("slides").style.zoom = String(Math.min(1, (window.innerWidth - 32) / 1280)); };
  fit();
  window.addEventListener("resize", fit);
  const name = reportBasename(model);
  document.title = name;                     // Chrome uses this as the PDF file name
  $("tb-title").textContent = `${model.campaign.client_name} · ${model.isComplete ? "Final" : "Interim"} report`;
  $("status").remove();
  await document.fonts.ready;
  fitTableText();
  await Promise.all([...document.images].map((img) => (img.complete ? null : new Promise((r) => { img.onload = img.onerror = r; }))));
  $("save-pdf").disabled = false;
  $("save-pdf").addEventListener("click", () => window.print());
}

main().catch((e) => {
  const s = $("status");
  s.classList.add("error");
  s.textContent = `Couldn't build the report: ${e.message}`;
});
