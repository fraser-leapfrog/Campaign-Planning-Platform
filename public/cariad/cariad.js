// Analytics → Cariad Mortgage Solutions: Facebook lead ads that book straight into YouCanBookMe.
// Back-end view: the client report link + password, Meta's ad figures, our leads and
// YouCanBookMe bookings, per-lead timeline, Retry / Mark as booked / Remove, CSV.
// Data: /api/cariad/* (worker/cariad.js proxies the Cariad Worker). Loaded as a module by index.html;
// the Analytics sub-tab handler calls window.Cariad.show() when the tab is opened.

const TZ = "Europe/London";
const STATUS = {
  received: "Received", processing: "Working on it", booked: "Booked", rebook_emailed: "Link emailed",
  rebooked: "Booked", staff_alerted: "Followed up", error: "Needs a look", imported: "Before go-live",
};
const EVENTS = {
  webhook_received: "Lead arrived from Facebook", queued: "Queued", meta_fetched: "Answers fetched from Facebook",
  time_unreadable: "Couldn't read the requested time", time_in_past: "Requested time had already passed",
  ycbm_intent_started: "Started a booking in YouCanBookMe", slot_unavailable: "Requested slot isn't free",
  slot_taken_at_confirm: "Slot was taken while booking", ycbm_booked: "Booked in YouCanBookMe",
  rebook_email_sent: "Re-book email sent", booking_link_sent: "Booking link emailed", ycbm_rebooked: "They booked themselves (YouCanBookMe)",
  staff_alert_sent: "Staff asked to follow up", staff_alert_failed: "Staff email failed (will retry)",
  admin_alerted: "Admin alerted by email", error: "Error", unstuck: "Restarted after a stall",
  manual_retry: "Retry requested from the dashboard", manual_mark_booked: "Marked as booked from the dashboard", imported_from_meta: "Added from Meta afterwards (came in before go-live, so not emailed)",
};
const CHANNEL = { meta_ad: "Meta ad", other_campaign: "Other campaign", direct: "No ad tracked", lead_form: "Lead form" };
const RANGES = [["7", "7 days"], ["30", "30 days"], ["90", "90 days"], ["0", "All time"]];
const statusLabel = (s) => STATUS[s] || s;
const eventLabel = (t) => (t && t.startsWith("status:") ? "Status → " + statusLabel(t.slice(7)) : EVENTS[t] || t || "");

const dtf = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const dtfLong = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
const fmt = (iso, long) => (iso ? (long ? dtfLong : dtf).format(new Date(iso)) : "");
const pct = (n, d) => (d ? Math.round((n / d) * 100) + "%" : "–");
const londonDay = (offsetDays) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.now() - offsetDays * 864e5));
const $ = (id) => document.getElementById(id);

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
const pill = (s) => el("span", { class: "cr-pill cr-s-" + s }, statusLabel(s));

const state = {
  range: "30", from: londonDay(29), to: londonDay(0), form: "", ad: "",
  leads: [], stats: null, forms: [], ads: [], followupHours: 48, truncatedAt: 0,
  bookings: [], webStats: null, webFilter: null, environment: null,
  statusFilter: null, report: undefined, meta: null, loading: false, error: null, notConnected: null, updatedAt: null, openId: null,
};

// ----------------------------------------------------------------------------- entry
let built = false;
let timer = null;
export async function show() {
  if (!built) build();
  if (state.report === undefined) loadReportAccess();
  if (!timer) timer = setInterval(() => { if (isVisible() && !document.hidden && state.openId === null) load(); }, 60000);
  await load();
}
const isVisible = () => { const v = $("view-cariad"); return v && !v.hidden && !$("view-analytics-hub").hidden; };

function build() {
  built = true;
  const root = $("cariad-dashboard");
  root.replaceChildren(
    el("div", { class: "range-row cr-filters" },
      el("div", { class: "cr-filter-line" },
        el("div", { class: "chip-group", role: "group", "aria-label": "Quick date ranges", id: "cr-presets" },
          RANGES.map(([v, l]) => el("button", { type: "button", class: "chip range-chip", "data-v": v, "aria-pressed": String(v === state.range) }, l))),
        el("label", { class: "cr-field" }, el("span", {}, "From"), el("input", { type: "date", id: "cr-from", value: state.from })),
        el("label", { class: "cr-field" }, el("span", {}, "To"), el("input", { type: "date", id: "cr-to", value: state.to }))),
      el("div", { class: "cr-filter-line" },
        el("label", { class: "cr-field" }, el("span", {}, "Form"), el("select", { id: "cr-form" }, el("option", { value: "" }, "All forms"))),
        el("label", { class: "cr-field" }, el("span", {}, "Ad"), el("select", { id: "cr-ad" }, el("option", { value: "" }, "All ads"))),
        el("div", { class: "cr-actions" },
          el("a", { class: "btn btn-ghost", id: "cr-export", href: "#", download: "" }, "Leads CSV"),
          el("a", { class: "btn btn-ghost", id: "cr-export-web", href: "#", download: "" }, "Website CSV"),
          el("button", { type: "button", class: "btn btn-ghost", id: "cr-refresh" }, "Refresh")))),
    el("div", { id: "cr-banner", class: "cr-banner", role: "alert", hidden: "" }),
    el("div", { id: "cr-body" }),
    el("div", { id: "cr-drawer-root", class: "cr-drawer-root" },
      el("div", { class: "cr-scrim", id: "cr-scrim" }),
      el("aside", { class: "cr-drawer", role: "dialog", "aria-modal": "true", "aria-labelledby": "cr-d-title" },
        el("div", { class: "cr-drawer-head" },
          el("h2", { id: "cr-d-title" }, "Lead"),
          el("button", { type: "button", class: "btn btn-ghost", id: "cr-d-close" }, "Close")),
        el("div", { class: "cr-drawer-body", id: "cr-d-body" }))),
  );

  $("cr-presets").addEventListener("click", (e) => {
    const b = e.target.closest("[data-v]");
    if (!b) return;
    const days = Number(b.dataset.v);
    state.range = b.dataset.v;
    state.from = days ? londonDay(days - 1) : "";
    state.to = days ? londonDay(0) : "";
    $("cr-from").value = state.from; $("cr-to").value = state.to;
    load();
  });
  for (const k of ["from", "to", "form", "ad"]) {
    $("cr-" + k).addEventListener("change", (e) => {
      state[k] = e.target.value;
      if (k === "from" || k === "to") state.range = null;
      load();
    });
  }
  $("cr-refresh").addEventListener("click", () => load());
  $("cr-scrim").addEventListener("click", closeLead);
  $("cr-d-close").addEventListener("click", closeLead);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && state.openId !== null) closeLead(); });
}

// ----------------------------------------------------------------------------- data
function query() {
  const p = new URLSearchParams();
  for (const k of ["from", "to", "form", "ad"]) if (state[k]) p.set(k, state[k]);
  return p.toString() ? "?" + p : "";
}

async function load() {
  state.loading = true; renderChrome();
  try {
    const res = await fetch("/api/cariad/leads" + query(), { headers: { Accept: "application/json" }, cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (["not_connected", "bad_password", "unreachable"].includes(data.error)) { state.notConnected = data; state.error = null; return; }
      throw new Error(data.error || "The server said " + res.status);
    }
    state.notConnected = null; state.error = null;
    state.leads = data.leads; state.stats = data.stats; state.forms = data.forms; state.ads = data.ads;
    state.followupHours = data.followupHours;
    state.truncatedAt = data.leads.length >= data.limit ? data.limit : 0;
    state.bookings = data.bookings || []; state.webStats = data.websiteStats || null; state.environment = data.environment || null;
    state.updatedAt = new Date().toISOString();
    loadMeta();
  } catch (e) {
    state.error = e.message;
  } finally {
    state.loading = false;
    renderChrome(); render();
  }
}

// Meta's own count of the "Form Submissions - YCBM" conversion, by ad. Separate from load() so a
// slow or refused Meta call never holds up the leads.
let metaSeq = 0;
async function loadMeta() {
  const seq = ++metaSeq;
  state.meta = null;
  const p = new URLSearchParams();
  for (const k of ["from", "to"]) if (state[k]) p.set(k, state[k]);
  let data;
  try {
    const res = await fetch("/api/cariad/meta-conversions" + (p.toString() ? "?" + p : ""), { headers: { Accept: "application/json" }, cache: "no-store" });
    data = res.ok ? await res.json() : { available: false, reason: "The server said " + res.status };
  } catch (e) {
    data = { available: false, reason: e.message };
  }
  if (seq !== metaSeq) return;
  state.meta = data;
  if (state.stats && !state.notConnected) render();
}
const gbp = (n) => "£" + Number(n).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// ----------------------------------------------------------------------------- render
function renderChrome() {
  $("cr-presets").querySelectorAll("[data-v]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.v === state.range)));
  fillSelect($("cr-form"), state.forms, "All forms", state.form);
  fillSelect($("cr-ad"), state.ads, "All ads", state.ad);
  $("cr-export").href = "/api/cariad/export.csv" + query();
  $("cr-export-web").href = "/api/cariad/export-bookings.csv" + query();
  $("cr-refresh").disabled = state.loading;
  $("cr-refresh").textContent = state.loading ? "Loading…" : "Refresh";
  const banner = $("cr-banner");
  banner.hidden = !state.error;
  banner.textContent = state.error ? "Couldn't load Cariad leads: " + state.error : "";
  const disabled = !!state.notConnected;
  $("cariad-dashboard").querySelector(".cr-filters").classList.toggle("cr-disabled", disabled);
}

function fillSelect(sel, values, allLabel, cur) {
  const list = cur && !values.includes(cur) ? [...values, cur] : values;
  sel.replaceChildren(el("option", { value: "" }, allLabel), ...list.map((v) => el("option", { value: v }, v)));
  sel.value = cur || "";
}

function render() {
  const body = $("cr-body");
  if (state.notConnected) return body.replaceChildren(notConnected(state.notConnected));
  if (!state.stats) return body.replaceChildren(el("div", { class: "chart-card cr-empty" }, state.loading ? "Loading…" : "No data yet."));
  const env = state.environment
    ? el("div", { class: "cr-env" }, el("strong", {}, state.environment.toUpperCase() + " COPY"), " Demo and test bookings, not Cariad's live data.")
    : null;
  body.replaceChildren(...[env,
    renderReportAccess(),
    el("h3", { class: "cr-section" }, "Facebook & Instagram ads"),
    el("p", { class: "cr-note" }, "Meta's own figures for these dates. Bookings = YouCanBookMe bookings Meta credits to the ads. The form and ad filters don't apply here."),
    renderAdKpis(), renderAdTable(),
    el("h3", { class: "cr-section" }, "Leads and bookings"),
    el("p", { class: "cr-note" }, "Our own records. Click a figure to filter the leads."),
    renderStats(state.stats), renderTable(),
    renderWeb()].filter(Boolean));
}

const int = (n) => Number(n).toLocaleString("en-GB");
const orDash = (v, f) => (v === null || v === undefined ? "–" : f(v));
const kpi = (label, value, sub, cls) =>
  el("div", { class: "cr-kpi cr-static" + (cls ? " " + cls : "") }, el("div", { class: "v" }, value), el("div", { class: "l" }, label), sub ? el("div", { class: "s" }, sub) : null);

function renderAdKpis() {
  const m = state.meta;
  if (!m || !m.available) {
    return el("section", { class: "cr-kpis" }, kpi("Ad figures", m ? "–" : "…", m ? m.reason : "asking Meta…"));
  }
  const t = m.totals;
  return el("section", { class: "cr-kpis", "aria-label": "Ad results" },
    kpi("Bookings", int(t.conversions), orDash(t.costPerConversion, (v) => gbp(v) + " each"), "cr-total"),
    kpi("Leads", int(t.leads), orDash(t.costPerLead, (v) => gbp(v) + " each")),
    kpi("Spent", gbp(t.spend)),
    kpi("Reach", int(t.reach), t.frequency ? `seen ${t.frequency}× each` : "people who saw an ad"),
    kpi("Impressions", int(t.impressions), orDash(t.cpm, (v) => gbp(v) + " per 1,000")),
    kpi("Link clicks", int(t.linkClicks), [orDash(t.ctr, (v) => v.toFixed(2) + "% CTR"), orDash(t.cpc, (v) => gbp(v) + " each")].join(" · ")));
}

function renderAdTable() {
  const m = state.meta;
  const ads = m && m.available ? m.byAd.filter((a) => a.spend > 0 || a.impressions > 0) : [];
  if (!ads.length) return null;
  const num = (label, v) => el("td", { "data-label": label, class: "cr-num" }, el("div", {}, v));
  return el("div", { class: "chart-card cr-table-card" },
    el("div", { class: "chart-card-head" }, el("h2", {}, "By ad"), el("span", { class: "cr-muted" }, ads.length + (ads.length === 1 ? " ad" : " ads") + " with spend")),
    el("div", { class: "cr-table-wrap" }, el("table", { class: "cr-table cr-static-rows" },
      el("thead", {}, el("tr", {}, [["Ad"], ["Spent", 1], ["Impressions", 1], ["Link clicks", 1], ["CTR", 1], ["Leads", 1], ["Cost per lead", 1], ["Bookings", 1]]
        .map(([h, n]) => el("th", { class: n ? "cr-num" : null }, h)))),
      el("tbody", {}, ads.map((a) => el("tr", {},
        el("td", { "data-label": "Ad" }, el("div", {}, a.adName, el("div", { class: "cr-muted" }, a.campaignName))),
        num("Spent", gbp(a.spend)), num("Impressions", int(a.impressions)), num("Link clicks", int(a.linkClicks)),
        num("CTR", orDash(a.ctr, (v) => v.toFixed(2) + "%")), num("Leads", int(a.leads)),
        num("Cost per lead", orDash(a.costPerLead, gbp)), num("Bookings", int(a.conversions))))))));
}

// ----------------------------------------------------------------------------- client report access
async function loadReportAccess() {
  state.report = null;
  try {
    const res = await fetch("/api/cariad/report-access", { headers: { Accept: "application/json" }, cache: "no-store" });
    state.report = res.ok ? await res.json() : { error: "The server said " + res.status };
  } catch (e) {
    state.report = { error: e.message };
  }
  if (state.stats && !state.notConnected) render();
}

function copyButton(label, text) {
  const b = el("button", { type: "button", class: "btn btn-ghost cr-small", onclick: async () => {
    try { await navigator.clipboard.writeText(text); b.textContent = "Copied"; }
    catch { b.textContent = "Couldn't copy"; }
    setTimeout(() => { b.textContent = label; }, 1500);
  } }, label);
  return b;
}

function renderReportAccess() {
  const r = state.report;
  if (!r) return null;
  const pass = r.password
    ? (() => {
        const shown = el("code", { class: "cr-secret" }, "••••••••••••");
        let visible = false;
        const toggle = el("button", { type: "button", class: "btn btn-ghost cr-small", onclick: () => {
          visible = !visible; shown.textContent = visible ? r.password : "••••••••••••"; toggle.textContent = visible ? "Hide" : "Show";
        } }, "Show");
        return el("div", { class: "cr-access-line" }, el("span", { class: "cr-access-k" }, "Password"), shown, toggle, copyButton("Copy password", r.password));
      })()
    : el("div", { class: "cr-access-line" }, el("span", { class: "cr-access-k" }, "Password"),
        el("span", { class: "cr-muted" }, r.error ? "Couldn't load: " + r.error : "Not set: add the CARIAD_REPORT_PASSWORD secret to The Pond"));
  return el("div", { class: "chart-card cr-access" },
    el("div", { class: "cr-access-head" },
      el("h2", {}, "Client report"),
      el("span", { class: "cr-muted" }, "Read-only page for Cariad: ad figures, leads and bookings. Signs in with the password only.")),
    r.url ? el("div", { class: "cr-access-line" }, el("span", { class: "cr-access-k" }, "Link"),
      el("a", { href: r.url, target: "_blank", rel: "noopener" }, r.url), copyButton("Copy link", r.url)) : null,
    pass);
}

function renderWeb() {
  const rows = state.bookings;
  const count = rows.length + (rows.length === 1 ? " website booking" : " website bookings");
  return el("div", { class: "chart-card cr-table-card" },
    el("div", { class: "chart-card-head" }, el("h2", {}, "Website bookings"),
      el("span", { class: "cr-muted" }, count + " · booked on YouCanBookMe without a lead form")),
    rows.length
      ? el("div", { class: "cr-table-wrap" }, el("table", { class: "cr-table cr-static-rows" },
          el("thead", {}, el("tr", {}, ["Booked on", "Name", "Contact", "Appointment"].map((h) => el("th", {}, h)))),
          el("tbody", {}, rows.map((b) => el("tr", {},
            el("td", { "data-label": "Booked on" }, el("div", {}, fmt(b.received_at))),
            el("td", { "data-label": "Name" }, el("div", {}, b.anonymised_at ? el("span", { class: "cr-muted" }, "Removed (retention)") : b.name || "–")),
            el("td", { "data-label": "Contact" }, el("div", {},
              b.phone ? el("div", {}, el("a", { href: "tel:" + b.phone }, b.phone)) : null,
              b.email ? el("div", { class: "cr-muted" }, el("a", { href: "mailto:" + b.email }, b.email)) : null)),
            el("td", { "data-label": "Appointment" }, el("div", {}, b.starts_at ? fmt(b.starts_at, true) : "–")))))))
      : el("div", { class: "cr-empty" }, "No website bookings in these dates."));
}

function notConnected(info) {
  const why = {
    not_connected: "The Pond hasn't been connected to the Cariad lead booker yet.",
    bad_password: "The Pond reached the Cariad lead booker, but its dashboard password didn't match.",
    unreachable: "The Pond couldn't reach the Cariad lead booker" + (info.detail ? ` (${info.detail})` : "") + ".",
  }[info.error];
  return el("div", { class: "chart-card cr-setup" },
    el("h2", {}, "Not connected yet"),
    el("p", {}, why),
    el("p", { class: "cr-muted" }, "Once the cariad-lead-booker Worker is deployed on Cariad's Cloudflare account, set two secrets on The Pond's Worker:"),
    el("pre", {}, "npx wrangler secret put CARIAD_DASHBOARD_URL --name campaign-planning-platform\n    # e.g. https://cariad-lead-booker.<subdomain>.workers.dev\nnpx wrangler secret put CARIAD_DASHBOARD_PASSWORD --name campaign-planning-platform\n    # the Cariad Worker's DASHBOARD_PASSWORD"));
}

function renderStats(s) {
  const card = (key, label, value, sub, cls) =>
    el("button", {
      type: "button", class: "cr-kpi" + (cls ? " " + cls : ""), "aria-pressed": String(state.statusFilter === key),
      onclick: () => { state.statusFilter = state.statusFilter === key ? null : key; render(); },
    }, el("div", { class: "v" }, value), el("div", { class: "l" }, label), sub ? el("div", { class: "s" }, sub) : null);
  const formBooked = s.booked + s.rebooked;
  const web = state.webStats ? state.webStats.total : 0;
  return el("section", { class: "cr-kpis", "aria-label": "Leads and bookings" },
    card(null, "Leads", String(s.total), s.inProgress ? s.inProgress + " being worked on" : "from the lead forms"),
    card("booked_any", "Bookings", String(formBooked + web), `${formBooked} from lead forms · ${web} website`, "cr-total"),
    card("awaiting", "Waiting to book", String(s.awaiting), "link emailed, not booked yet"),
    card("staff_alerted", "Followed up", String(s.staffAlerted), `staff chased after ${state.followupHours}h`),
    card("imported", "Before go-live", String(state.leads.filter((l) => l.status === "imported").length), "came in before 8 Dec, not emailed"),
    s.errors ? card("error", "Needs a look", String(s.errors), "something went wrong", "cr-alert") : null,
  );
}

function matchesStatus(l) {
  const f = state.statusFilter;
  if (!f) return true;
  if (f === "awaiting") return l.status === "rebook_emailed" || l.status === "staff_alerted";
  if (f === "staff_alerted") return !!l.staff_alerted_at;
  if (f === "booked_any") return l.status === "booked" || l.status === "rebooked";
  return l.status === f;
}

function renderTable() {
  const rows = state.leads.filter(matchesStatus);
  const count = state.truncatedAt
    ? `Showing the newest ${state.truncatedAt} leads (narrow the dates to see older ones)`
    : rows.length + (rows.length === 1 ? " lead" : " leads") + (state.statusFilter ? " (filtered by the card above)" : "");
  const stop = (e) => e.stopPropagation();
  return el("div", { class: "chart-card cr-table-card" },
    el("div", { class: "chart-card-head" }, el("h2", {}, "Leads"),
      el("span", { class: "cr-muted" }, count + (state.updatedAt ? " · updated " + fmt(state.updatedAt) : ""))),
    rows.length
      ? el("div", { class: "cr-table-wrap" }, el("table", { class: "cr-table" },
          el("thead", {}, el("tr", {}, ["Received", "Name", "Contact", "Preferred time", "Status", "Booked"].map((h) => el("th", {}, h)))),
          el("tbody", {}, rows.map((l) => {
            const requested = l.requested_start ? fmt(l.requested_start, true) : l.requested_raw ? "Unreadable: " + l.requested_raw : "–";
            const booked = l.booked_at || l.rebooked_at;
            return el("tr", { tabindex: "0", onclick: () => openLead(l.id), onkeydown: (e) => { if (e.key === "Enter") openLead(l.id); } },
              el("td", { "data-label": "Received" }, el("div", {}, fmt(l.received_at))),
              el("td", { "data-label": "Name" }, el("div", {}, l.anonymised_at ? el("span", { class: "cr-muted" }, "Removed (retention)") : l.name || "–")),
              el("td", { "data-label": "Contact" }, el("div", {},
                l.phone ? el("div", {}, el("a", { href: "tel:" + l.phone, onclick: stop }, l.phone)) : null,
                l.email ? el("div", { class: "cr-muted" }, el("a", { href: "mailto:" + l.email, onclick: stop }, l.email)) : null)),
              el("td", { "data-label": "Preferred time" }, el("div", {}, requested)),
              el("td", { "data-label": "Status" }, el("div", {}, pill(l.status))),
              el("td", { "data-label": "Booked" }, el("div", {}, booked ? fmt(booked) : el("span", { class: "cr-muted" }, "–"))));
          }))))
      : el("div", { class: "cr-empty" }, "No leads match these filters."));
}

// ----------------------------------------------------------------------------- lead drawer
let lastFocus = null;
async function openLead(id) {
  if (state.openId === null) lastFocus = document.activeElement;
  state.openId = id;
  $("cr-drawer-root").classList.add("open");
  document.body.classList.add("cr-locked");
  $("cr-d-title").textContent = "Loading…";
  $("cr-d-body").replaceChildren();
  $("cr-d-close").focus();
  try {
    const res = await fetch(`/api/cariad/leads/${id}/events`, { cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "The server said " + res.status);
    if (state.openId === id) renderLead(data);
  } catch (e) {
    $("cr-d-body").replaceChildren(el("div", { class: "cr-err" }, "Couldn't load this lead: " + e.message));
  }
}
function closeLead() {
  state.openId = null;
  $("cr-drawer-root").classList.remove("open");
  document.body.classList.remove("cr-locked");
  if (lastFocus) lastFocus.focus();
}

function renderLead({ lead: l, events }) {
  $("cr-d-title").textContent = l.anonymised_at ? `Lead #${l.id} (details removed)` : l.name || `Lead #${l.id}`;
  const row = (k, v) => (v ? [el("dt", {}, k), el("dd", {}, v)] : []);
  const actions = el("div", { class: "cr-drawer-actions" });
  if (l.status === "error") actions.append(el("button", { type: "button", class: "btn btn-primary", onclick: () => act(l.id, "retry", "Retrying…") }, "Retry now"));
  if (["rebook_emailed", "staff_alerted", "error", "imported"].includes(l.status)) {
    actions.append(el("button", {
      type: "button", class: "btn btn-ghost",
      onclick: () => { if (confirm("Mark this lead as booked? Do this if they've booked but the dashboard missed it.")) act(l.id, "mark-booked", "Saving…"); },
    }, "Mark as booked"));
  }
  if (l.status !== "processing") {
    actions.append(el("button", {
      type: "button", class: "btn btn-ghost cr-remove",
      onclick: () => { if (confirm("Permanently remove this lead and its details from the dashboard? This can't be undone. It won't delete it from Meta's Leads Center.")) act(l.id, "remove", "Removing…"); },
    }, "Remove lead"));
  }
  $("cr-d-body").replaceChildren(
    el("dl", {},
      row("Status", pill(l.status)),
      row("Phone", l.phone ? el("a", { href: "tel:" + l.phone }, l.phone) : null),
      row("Email", l.email ? el("a", { href: "mailto:" + l.email }, l.email) : null),
      row("Asked for", l.requested_start ? fmt(l.requested_start, true) : l.requested_raw),
      row("Answer as sent", l.requested_raw),
      row("Text messages", l.sms_consent === null || l.sms_consent === undefined ? null : l.sms_consent ? "Yes" : "No"),
      row("Received", fmt(l.received_at, true)),
      row("Booked", fmt(l.booked_at || l.rebooked_at, true)),
      row("YCBM booking", l.ycbm_booking_id),
      row("Form / ad", [l.form_id, l.ad_id].filter(Boolean).join(" / ")),
      row("Attempts", l.attempts ? String(l.attempts) : null),
      row("Next retry", l.next_attempt_at && l.status === "error" ? fmt(l.next_attempt_at, true) : null)),
    l.error ? el("div", { class: "cr-err" }, l.error) : null,
    actions.childElementCount ? actions : null,
    el("h3", {}, "Timeline"),
    el("ol", { class: "cr-timeline" }, events.map((ev) =>
      el("li", { class: ev.type === "error" ? "err" : "" },
        el("div", {}, eventLabel(ev.type)),
        el("div", { class: "when" }, fmt(ev.created_at, true)),
        ev.detail_json ? el("div", { class: "detail" }, prettyDetail(ev.detail_json)) : null))),
  );
}
function prettyDetail(j) {
  try {
    return Object.entries(JSON.parse(j)).map(([k, v]) => k + ": " + (typeof v === "object" ? JSON.stringify(v) : v)).join("\n");
  } catch {
    return j;
  }
}

async function act(id, action, busy) {
  $("cr-d-body").querySelectorAll(".cr-drawer-actions button").forEach((b) => { b.disabled = true; });
  $("cr-d-title").textContent = busy;
  try {
    const res = await fetch(`/api/cariad/leads/${id}/${action}`, { method: "POST", headers: { "X-Requested-With": "pond" } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "The server said " + res.status);
    if (action === "remove") {
      closeLead();
      await load();
      return;
    }
    if (action === "retry") await new Promise((r) => setTimeout(r, 1500));
    await Promise.all([load(), openLead(id)]);
  } catch (e) {
    alert(e.message);
    openLead(id);
  }
}

window.Cariad = { show };
