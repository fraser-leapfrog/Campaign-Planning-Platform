// Paid Socials client dashboard (public/client/dash.html, data from worker/client-dash.js).
// Lives at /reports/<slug> (or /client/<slug> on The Pond); everything it fetches is relative to that.
import { columnChart } from "./charts.js";

const TZ = "Europe/London";
const slug = location.pathname.replace(/\/+$/, "").split("/").pop();
// ?view=social: the "Paid social" tab of a Billboard client link (same address and password, worker/share.js).
const SOCIAL_TAB = new URLSearchParams(location.search).get("view") === "social";
const api = `api/${encodeURIComponent(slug)}`;
const apiUrl = (path = "", params = {}) => {
  const q = new URLSearchParams(params);
  if (SOCIAL_TAB) q.set("view", "social");
  return `${api}${path}${q.toString() ? "?" + q : ""}`;
};
const RANGES = [["7", "7 days"], ["30", "30 days"], ["90", "90 days"], ["month", "This month"], ["lastmonth", "Last month"]];
if (SOCIAL_TAB) RANGES.unshift(["campaign", "Whole campaign"]);

const $ = (id) => document.getElementById(id);
const gbp = (n) => "£" + Number(n || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const gbp0 = (n) => "£" + Math.round(Number(n || 0)).toLocaleString("en-GB");
const int = (n) => Math.round(Number(n || 0)).toLocaleString("en-GB");
const orDash = (v, f) => (v === null || v === undefined ? "–" : f(v));
const londonDay = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);
const addDays = (day, n) => new Date(Date.parse(day + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const shortDay = (day) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short" }).format(new Date(day + "T00:00:00Z"));
const longDay = (day) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "long", year: "numeric" }).format(new Date(day + "T00:00:00Z"));
const when = (iso) => (iso ? new Intl.DateTimeFormat("en-GB", { timeZone: TZ, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(iso)) : "–");
const timeOf = (iso) => new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit" }).format(new Date(iso));

function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) e.append(k instanceof Node ? k : String(k));
  return e;
}

function rangeFor(key) {
  const today = londonDay();
  if (key === "month") return { from: today.slice(0, 8) + "01", to: today };
  if (key === "lastmonth") {
    const lastPrev = addDays(today.slice(0, 8) + "01", -1);
    return { from: lastPrev.slice(0, 8) + "01", to: lastPrev };
  }
  if (key === "campaign") return { from: null, to: null };   // the server picks the campaign's dates
  return { from: addDays(today, -((Number(key) || 30) - 1)), to: today };
}

const START = SOCIAL_TAB ? "campaign" : "30";
const state = { range: START, ...rangeFor(START), metric: "spend", data: null, brand: null, seq: 0, loading: false, error: null };

// ----------------------------------------------------------------------------- brand
function applyBrand(b) {
  if (!b) return;
  state.brand = b;
  const c = /^#[0-9a-f]{6}$/i.test(b.colour || "") ? b.colour : "#5b2a86";
  const [r, g, bl] = [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  document.documentElement.style.setProperty("--accent", c);
  document.documentElement.style.setProperty("--on-accent", lum > 0.45 ? "#1d1622" : "#fff");
  document.title = `${b.client_name} · Ad results`;
  $("brand").replaceChildren(b.has_logo ? logo(b) : el("span", { class: "name" }, b.client_name));
}
const logo = (b) => (b.has_logo ? el("img", { src: apiUrl("/photo", { v: b.logo_v || 0 }), alt: b.client_name }) : null);

// ----------------------------------------------------------------------------- load
async function load() {
  const seq = ++state.seq;
  state.loading = true; renderControls();
  try {
    const dates = state.from && state.to ? { from: state.from, to: state.to } : {};
    const res = await fetch(apiUrl("", dates), { headers: { Accept: "application/json" }, cache: "no-store" });
    const d = await res.json().catch(() => ({}));
    if (seq !== state.seq) return;
    if (d.needs_password && SOCIAL_TAB) return location.replace(slug);   // sign in on the Billboards page
    if (d.needs_password) { applyBrand(d); return showLogin(); }
    // "Whole campaign": show the dates the server picked in the date boxes.
    if (SOCIAL_TAB && d.range && state.range === "campaign") {
      state.from = d.range.since; state.to = d.range.until;
      if (controls) { controls.querySelector('[aria-label="From"]').value = state.from; controls.querySelector('[aria-label="To"]').value = state.to; }
    }
    if (!res.ok) throw new Error(d.error || "Something went wrong. Please try again shortly.");
    applyBrand(d);
    state.data = d; state.error = null;
  } catch (e) {
    if (seq === state.seq) state.error = e.message;
  } finally {
    if (seq === state.seq) { state.loading = false; if (state.data || state.error) render(); }
  }
}

function showLogin(message) {
  $("top-right").replaceChildren();
  $("foot").hidden = true;
  const b = state.brand || {};
  const input = el("input", { type: "password", autocomplete: "current-password", "aria-label": "Password", placeholder: "Password", required: "" });
  const err = el("div", { class: "err", role: "alert" }, message || "");
  const btn = el("button", { class: "btn", type: "submit" }, "View results");
  const form = el("form", { class: "login", onsubmit: async (e) => {
    e.preventDefault();
    btn.disabled = true; err.textContent = "";
    try {
      const res = await fetch(apiUrl("/login"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: input.value }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || "That didn't work. Please try again.");
      $("app").replaceChildren(el("div", { class: "loading" }, "Loading…"));
      load();
    } catch (x) { err.textContent = x.message; btn.disabled = false; input.focus(); }
  } },
    logo(b), el("h1", {}, b.client_name || "Ad results"),
    el("p", { class: "muted" }, "Your Facebook and Instagram ad results, live. Enter the password Leapfrog Advertising gave you."),
    input, err, btn);
  $("app").replaceChildren(form);
  input.focus();
}

// ----------------------------------------------------------------------------- render
let controls;
function renderControls() {
  if (!controls) return;
  controls.querySelectorAll("[data-v]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.v === state.range)));
}

function buildControls() {
  const from = el("input", { type: "date", value: state.from, max: londonDay(), "aria-label": "From" });
  const to = el("input", { type: "date", value: state.to, max: londonDay(), "aria-label": "To" });
  controls = el("div", { class: "controls", role: "group", "aria-label": "Dates" },
    RANGES.map(([v, l]) => el("button", { type: "button", class: "chip", "data-v": v, "aria-pressed": String(v === state.range), onclick: () => {
      state.range = v; Object.assign(state, rangeFor(v)); if (state.from) { from.value = state.from; to.value = state.to; } load();
    } }, l)),
    el("label", {}, "From", from), el("label", {}, "To", to));
  for (const [input, key] of [[from, "from"], [to, "to"]]) {
    input.addEventListener("change", () => { if (!input.value) return; state[key] = input.value; state.range = null; renderControls(); load(); });
  }
  return controls;
}

function render() {
  const d = state.data;
  $("top-right").replaceChildren(el("button", { type: "button", class: "linklike", onclick: signOut }, "Sign out"));
  if (!controls) buildControls();
  const parts = [
    SOCIAL_TAB ? tabs() : null,
    el("h1", {}, `${state.brand.client_name}`),
    el("p", { class: "sub" }, d ? `Facebook and Instagram ad results, ${longDay(d.range.since)} to ${longDay(d.range.until)}` : ""),
    controls,
  ];
  if (state.error) parts.push(el("div", { class: "banner", role: "alert" }, state.error));
  if (d) {
    if (d.bookings) parts.push(...bookingsSection(d.bookings, d.range));
    parts.push(...adsSection(d.meta, !!d.bookings));
  }
  $("app").replaceChildren(...parts.filter(Boolean));
  renderControls();
  if (d) {
    $("foot").hidden = false;
    $("foot-note").textContent = `Ad figures come from Meta and update every few minutes${d.fetched_at ? ` (last ${timeOf(d.fetched_at)})` : ""}. Today's figures are so far.`;
  }
}

const kpi = (label, value, sub, hi) =>
  el("div", { class: "kpi" + (hi ? " hi" : "") }, el("div", { class: "v" }, value), el("div", { class: "l" }, label), sub ? el("div", { class: "s" }, sub) : null);

function table(cols, rows, emptyText) {
  if (!rows.length) return el("div", { class: "empty" }, emptyText || "Nothing in these dates.");
  return el("div", { class: "table-wrap" }, el("table", {},
    el("thead", {}, el("tr", {}, cols.map(([h, n]) => el("th", { class: n ? "num" : null }, h)))),
    el("tbody", {}, rows.map((r) => el("tr", {}, r.map((v, i) => el("td", { class: cols[i][1] ? "num" : null }, v)))))));
}

// Cariad: bookings first, then leads (their own records, from the booking system).
// "Bookings" = every booking on the YouCanBookMe page, whether or not the person filled in a lead form first.
function bookingsSection(b, range) {
  const out = [el("h2", {}, "Bookings and leads")];
  if (b.error) return [...out, el("div", { class: "banner" }, b.error)];
  const s = b.summary || { leads: 0, booked: 0, websiteBookings: 0 };
  const list = b.bookings || b.websiteBookings;
  const total = s.bookings ?? s.booked + s.websiteBookings;
  const viaForm = s.fromLeadForm ?? s.booked;
  const since = b.trackingSince && (!range || !range.since || range.since < b.trackingSince)
    ? ` Bookings are recorded from ${new Date(b.trackingSince + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}, when booking tracking started.` : "";
  out.push(el("p", { class: "note" }, "Every booking made on the booking page, and every lead from the Facebook lead forms, in these dates." + since));
  const contact = (kind, v) => (v ? el("a", { href: (kind === "tel" ? "tel:" : "mailto:") + v }, v) : "–");
  const formFirst = (x) => (x.fromLeadForm === undefined ? "–" : x.fromLeadForm ? "Yes" : "No");
  out.push(
    el("section", { class: "kpis" },
      kpi("Bookings", int(total), total ? `${int(viaForm)} had filled in a lead form first` : "booked on the booking page", true),
      kpi("Leads", int(s.leads), s.leads ? `from the lead forms · ${Math.round((s.booked / s.leads) * 100)}% have booked` : "from the Facebook lead forms")),
    el("div", { class: "card" },
      el("div", { class: "card-head" }, el("h3", {}, "Bookings"), el("span", { class: "muted" }, int(list.length))),
      table([["Booked on"], ["Name"], ["Phone"], ["Email"], ["Appointment"], ["Lead form first?"]],
        list.map((x) => x.removed ? [when(x.booked), el("span", { class: "muted" }, "Removed"), "–", "–", when(x.appointment), formFirst(x)]
          : [when(x.booked), x.name || "–", contact("tel", x.phone), contact("mail", x.email), when(x.appointment), formFirst(x)]),
        "No bookings in these dates.")),
    el("div", { class: "card" },
      el("div", { class: "card-head" }, el("h3", {}, "Leads"), el("span", { class: "muted" }, int(b.leads.length))),
      table([["Received"], ["Name"], ["Phone"], ["Email"], ["Status"]],
        b.leads.map((l) => l.removed ? [when(l.received), el("span", { class: "muted" }, "Removed"), "–", "–", l.status]
          : [when(l.received), l.name || "–", contact("tel", l.phone), contact("mail", l.email),
            el("div", {}, el("span", { class: "pill" + (l.status === "Booked" ? " live" : "") }, l.status), l.booked ? el("div", { class: "muted" }, "booked " + when(l.booked)) : null)]),
        "No leads in these dates.")));
  return out;
}

function adsSection(m, bookingsShown) {
  const out = [el("h2", {}, "Facebook and Instagram ads")];
  if (!m || m.error) return [...out, el("div", { class: "banner" }, (m && m.error) || "Ad figures aren't available right now.")];
  const t = m.totals;
  out.push(el("section", { class: "kpis" },
    t.leads || !m.conversions.length ? kpi("Leads", int(t.leads), orDash(t.costPerLead, (v) => gbp(v) + " each"), !bookingsShown) : null,
    m.conversions.map((c) => kpi(c.name, int(c.count), orDash(c.costEach, (v) => gbp(v) + " each"), !bookingsShown)),
    kpi("Spent", gbp(t.spend), t.linkClicks ? orDash(t.cpc, (v) => gbp(v) + " per link click") : null),
    kpi("People reached", int(t.reach), t.frequency ? `saw an ad ${t.frequency}× each on average` : null),
    kpi("Impressions", int(t.impressions), orDash(t.cpm, (v) => gbp(v) + " per 1,000")),
    kpi("Link clicks", int(t.linkClicks), orDash(t.ctr, (v) => v.toFixed(2) + "% of impressions"))));
  out.push(chart(m));
  out.push(el("div", { class: "card" },
    el("div", { class: "card-head" }, el("h3", {}, "Campaigns"), el("span", { class: "muted" }, `${m.campaigns.filter((c) => c.status === "live").length} live`)),
    resultsTable("Campaign", m.campaigns, (c) => el("div", {}, c.name, " ", el("span", { class: "pill" + (c.status === "live" ? " live" : "") }, c.status === "live" ? "Live" : "Ended")), m),
  ));
  if (m.ads.length) out.push(el("div", { class: "card" },
    el("div", { class: "card-head" }, el("h3", {}, "Ads"), el("span", { class: "muted" }, "most spend first")),
    resultsTable("Ad", m.ads, (a) => el("div", {}, a.name, el("div", { class: "muted" }, a.campaign)), m)));
  if (m.conversions.length) out.push(el("p", { class: "note" }, `${m.conversions.map((c) => c.name).join(" and ")}: as Meta counts ${m.conversions.length > 1 ? "them" : "it"}, which can include people who saw an ad without clicking it.`));
  return out;
}

function resultsTable(label, rows, nameCell, m) {
  const conv = m.conversions.length ? m.conversions[0].name : null;
  const showLeads = rows.some((r) => r.leads) || !conv;
  const cols = [[label], ["Spent", 1], ["Impressions", 1], ["Link clicks", 1], ["CTR", 1]];
  if (showLeads) cols.push(["Leads", 1], ["Cost per lead", 1]);
  if (conv) cols.push([conv, 1]);
  return table(cols, rows.map((r) => [nameCell(r), gbp(r.spend), int(r.impressions), int(r.linkClicks), orDash(r.ctr, (v) => v.toFixed(2) + "%"),
    ...(showLeads ? [int(r.leads), orDash(r.costPerLead, gbp)] : []), ...(conv ? [int(r.conversions)] : [])]), "No ads ran in these dates.");
}

function chart(m) {
  const metrics = [["spend", "Spent"], ...(m.totals.leads ? [["leads", "Leads"]] : []), ...(m.conversions.length ? [["conversions", m.conversions[0].name]] : []), ["linkClicks", "Link clicks"], ["impressions", "Impressions"]];
  const [key, label] = metrics.find((x) => x[0] === state.metric) || metrics[0];
  const days = m.daily;
  const values = days.map((r) => r[key] || 0);
  const total = values.reduce((a, b) => a + b, 0);
  const today = londonDay();
  const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#5b2a86";
  const wrap = el("div", {});
  // The shared chart draws in Leapfrog purple; swap in the client's colour (and a paler one for today).
  wrap.innerHTML = columnChart(days.map((r) => shortDay(r.date)), values, {
    height: 230, labelEvery: Math.max(1, Math.ceil(days.length / 10)), axisFont: 11, title: `${label} per day`, partialIndex: days.findIndex((r) => r.date === today),
  }).replaceAll("#510780", accent).replaceAll("#c4a1e0", accent + "66");
  return el("div", { class: "card" },
    el("div", { class: "card-head" }, el("h3", {}, `${label} per day`), el("span", { class: "muted" }, `${key === "spend" ? gbp0(total) : int(total)} in total`)),
    el("div", { class: "chips", role: "group", "aria-label": "Chart figure" },
      metrics.map(([k, l]) => el("button", { type: "button", class: "chip", "aria-pressed": String(k === key), onclick: () => { state.metric = k; render(); } }, l))),
    wrap);
}

// Billboards | Paid social, on a Billboard client link that has both.
function tabs() {
  return el("nav", { class: "views", "aria-label": "Results" },
    el("a", { href: slug }, "Billboards"),
    el("a", { href: `${slug}?view=social`, "aria-current": "page" }, "Paid social"));
}

async function signOut() {
  await fetch(apiUrl("/logout"), { method: "POST" }).catch(() => {});
  if (SOCIAL_TAB) return location.replace(slug);
  state.data = null; controls = null;
  showLogin();
}

load();
// Keep it live while it's open: refresh every 10 minutes when the tab is visible.
setInterval(() => { if (!document.hidden && state.data) load(); }, 10 * 60 * 1000);
