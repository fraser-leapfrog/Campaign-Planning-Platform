// Small hand-written SVG column charts for the report (port of charts.py).
// One axis per chart; bars <= 24px, rounded only at the data end; hairline grid;
// labels in ink colours; an optional reference line (agreed plays per day).

const SERIES = "#510780";   // deep purple bars
const MUTED = "#8b7797";    // mauve axis labels
const GRID = "#eee0f5";     // lavender hairlines
const BASELINE = "#c9b3d8";
const REF = "#e43f84";      // Leapfrog pink: agreed-plays line
const PARTIAL = "#c4a1e0";  // lighter purple: a day/week/month still in progress or cut short (client page)

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export function niceTicks(max, target = 4) {
  if (max <= 0) return [0, 1];
  const raw = max / target;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const n = Math.ceil(max / step);
  return Array.from({ length: n + 1 }, (_, i) => i * step);
}

export function fmtNum(v) {
  if (Math.abs(v) >= 1e6) return `${(v / 1e6).toFixed(1).replace(/\.0$/, "")}M`;
  if (Math.abs(v) >= 1e4) return `${Math.round(v / 1000)}k`;
  if (v !== Math.round(v)) return v.toFixed(1);
  return Math.round(v).toLocaleString("en-GB");
}

function column(x, yTop, w, yBase, color) {
  const h = yBase - yTop;
  if (h <= 0.5) return "";
  const r = Math.min(4, w / 2, h);
  return `<path d="M${x.toFixed(1)},${yBase.toFixed(1)} V${(yTop + r).toFixed(1)} Q${x.toFixed(1)},${yTop.toFixed(1)} ` +
    `${(x + r).toFixed(1)},${yTop.toFixed(1)} H${(x + w - r).toFixed(1)} Q${(x + w).toFixed(1)},${yTop.toFixed(1)} ` +
    `${(x + w).toFixed(1)},${(yTop + r).toFixed(1)} V${yBase.toFixed(1)} Z" fill="${color}"/>`;
}

export function columnChart(labels, values, { width = 680, height = 220, labelEvery = 1, axisFont = 10,
  refValue = null, title = "", partialIndex = -1, tips = null } = {}) {
  // partialIndex: one bar index, or an array of them, drawn in the lighter colour.
  // tips: optional list of hover texts, one per bar (live dashboard only). Each bar then gets an invisible
  // full-height strip that chartTips() below listens to, so the number shows wherever you hover in that column.
  const partial = new Set([].concat(partialIndex));
  const left = 12 + axisFont * 4, right = 8, top = 12, bottom = 14 + axisFont * 2;
  const plotW = width - left - right, plotH = height - top - bottom;
  const ticks = niceTicks(Math.max(0, ...values, refValue || 0));
  const yMax = ticks[ticks.length - 1];
  const slot = plotW / Math.max(values.length, 1);
  const barW = Math.min(24, Math.max(slot - 2, 1));
  const yBase = top + plotH;
  const p = [`<svg viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="${esc(title)}" ` +
    `xmlns="http://www.w3.org/2000/svg" style="font-family: inherit; font-variant-numeric: tabular-nums;">`];
  for (const t of ticks) {
    const y = yBase - (t / yMax) * plotH;
    p.push(`<line x1="${left}" x2="${width - right}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="${t === 0 ? BASELINE : GRID}" stroke-width="1"/>`);
    p.push(`<text x="${left - 6}" y="${(y + axisFont * 0.35).toFixed(1)}" text-anchor="end" font-size="${axisFont}" fill="${MUTED}">${fmtNum(t)}</text>`);
  }
  values.forEach((v, i) => {
    const x = left + i * slot + (slot - barW) / 2;
    const yTop = yMax ? yBase - (v / yMax) * plotH : yBase;
    if (tips) {
      // Bar first, then the see-through hover strip on top, so pointing at the bar itself still counts.
      p.push(column(x, yTop, barW, yBase, partial.has(i) ? PARTIAL : SERIES));
      p.push(`<rect class="hit" x="${(left + i * slot).toFixed(1)}" y="${top}" width="${slot.toFixed(1)}" height="${plotH.toFixed(1)}" ` +
        `fill="transparent" data-tip="${esc(tips[i])}" data-top="${yTop.toFixed(1)}"/>`);
    } else {
      p.push(`<g><title>${esc(labels[i])}: ${Math.round(v).toLocaleString("en-GB")}</title>${column(x, yTop, barW, yBase, partial.has(i) ? PARTIAL : SERIES)}</g>`);
    }
    if (i % labelEvery === 0) {
      p.push(`<text x="${(x + barW / 2).toFixed(1)}" y="${yBase + axisFont + 8}" text-anchor="middle" font-size="${axisFont}" fill="${MUTED}">${esc(labels[i])}</text>`);
    }
  });
  if (refValue) {
    const y = yBase - (refValue / yMax) * plotH;
    p.push(`<line x1="${left}" x2="${width - right}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="${REF}" stroke-width="2"/>`);
  }
  p.push("</svg>");
  return p.join("");
}

// Hover box for charts drawn with `tips`: shows the bar's text just above the bar you point at (or tap on a phone).
// Call once per chart container after setting its innerHTML. The container needs position: relative.
export function chartTips(el) {
  const svg = el.querySelector("svg");
  if (!svg) return;
  const box = document.createElement("div");
  box.className = "chart-tip";
  box.hidden = true;
  el.appendChild(box);
  let on = null;
  const hide = () => { box.hidden = true; if (on) on.setAttribute("fill", "transparent"); on = null; };
  const show = (hit) => {
    if (on === hit) return;
    hide();
    on = hit;
    hit.setAttribute("fill", "rgba(81, 7, 128, 0.07)");   // faint purple band behind the bar
    box.innerHTML = hit.dataset.tip;   // the page builds this text itself, with names and dates escaped
    box.hidden = false;
    // Place it centred over the column and just above the bar top, kept inside the chart.
    const scale = svg.getBoundingClientRect().width / svg.viewBox.baseVal.width;
    const r = hit.getBoundingClientRect(), c = el.getBoundingClientRect();
    const mid = r.left - c.left + r.width / 2;
    const x = Math.min(Math.max(mid - box.offsetWidth / 2, 0), el.clientWidth - box.offsetWidth);
    const y = Math.max(Number(hit.dataset.top) * scale + (svg.getBoundingClientRect().top - c.top) - box.offsetHeight - 8, 0);
    box.style.left = `${x}px`;
    box.style.top = `${y}px`;
  };
  svg.addEventListener("pointermove", (e) => { if (e.target.classList.contains("hit")) show(e.target); else hide(); });
  svg.addEventListener("pointerdown", (e) => { if (e.target.classList.contains("hit")) show(e.target); });
  svg.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") hide(); });
}
