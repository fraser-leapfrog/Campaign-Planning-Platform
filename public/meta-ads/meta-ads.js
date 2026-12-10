// Analytics → client Meta ad boards (Elite Refinishing Co. first). Meta's own figures for one
// client ad account: headline numbers, a day-by-day chart, and per-campaign / per-ad tables.
// Data: /api/meta-ads/:client/summary (worker/meta-ads.js asks Meta's Marketing API directly).
// Loaded as a module by index.html; the Analytics sub-tab handler calls
// window.MetaAds.show(client, containerId, viewId) when the tab is opened.

import { columnChart } from "../billboard/charts.js";

const TZ = "Europe/London";
const RANGES = [["7", "7 days"], ["30", "30 days"], ["90", "90 days"], ["month", "This month"], ["lastmonth", "Last month"]];
const METRICS = [
  ["spend", "Spent", (v) => gbp(v)],
  ["leads", "Leads", (v) => int(v)],
  ["linkClicks", "Link clicks", (v) => int(v)],
  ["impressions", "Impressions", (v) => int(v)],
];
const OBJECTIVE = {
  OUTCOME_LEADS: "Leads", OUTCOME_ENGAGEMENT: "Engagement", OUTCOME_TRAFFIC: "Traffic", OUTCOME_AWARENESS: "Awareness",
  OUTCOME_SALES: "Sales", OUTCOME_APP_PROMOTION: "App promotion", LEAD_GENERATION: "Leads", LINK_CLICKS: "Traffic",
  CONVERSIONS: "Conversions", MESSAGES: "Messages", REACH: "Reach", BRAND_AWARENESS: "Awareness", POST_ENGAGEMENT: "Engagement",
};
const STATUS = {
  ACTIVE: ["Live", "live"], PAUSED: ["Paused", "off"], CAMPAIGN_PAUSED: ["Paused", "off"], ADSET_PAUSED: ["Paused", "off"],
  ARCHIVED: ["Archived", "off"], DELETED: ["Deleted", "off"], IN_PROCESS: ["Processing", "warn"], WITH_ISSUES: ["Has issues", "bad"],
  PENDING_REVIEW: ["In review", "warn"], DISAPPROVED: ["Rejected", "bad"], PENDING_BILLING_INFO: ["Billing needed", "bad"],
};

const gbp = (n) => "£" + Number(n).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const gbp0 = (n) => "£" + Math.round(Number(n)).toLocaleString("en-GB");
const int = (n) => Math.round(Number(n)).toLocaleString("en-GB");
const orDash = (v, f) => (v === null || v === undefined ? "–" : f(v));
const londonDay = (d = new Date()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const addDays = (day, n) => new Date(Date.parse(day + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const shortDay = (day) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short" }).format(new Date(day + "T00:00:00Z"));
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
    const firstThis = today.slice(0, 8) + "01";
    const lastPrev = addDays(firstThis, -1);
    return { from: lastPrev.slice(0, 8) + "01", to: lastPrev };
  }
  const days = Number(key) || 30;
  return { from: addDays(today, -(days - 1)), to: today };
}

// ----------------------------------------------------------------------------- one board per client
const boards = new Map();

export async function show(client, containerId, viewId) {
  let b = boards.get(client);
  if (!b) { b = new Board(client, containerId, viewId); boards.set(client, b); }
  await b.show();
}

class Board {
  constructor(client, containerId, viewId) {
    this.client = client;
    this.root = document.getElementById(containerId);
    this.viewId = viewId;
    this.state = { range: "30", ...rangeFor("30"), metric: "spend", data: null, loading: false, error: null, notConnected: false, seq: 0 };
    this.timer = null;
    this.build();
  }

  visible() {
    const v = document.getElementById(this.viewId);
    return v && !v.hidden && !document.getElementById("view-socials").hidden;
  }

  async show() {
    // Meta's figures move slowly; refresh every 10 minutes while the tab is on screen.
    if (!this.timer) this.timer = setInterval(() => { if (this.visible() && !document.hidden) this.load(); }, 10 * 60 * 1000);
    await this.load();
  }

  build() {
    const s = this.state;
    this.presets = el("div", { class: "chip-group", role: "group", "aria-label": "Quick date ranges" },
      RANGES.map(([v, l]) => el("button", { type: "button", class: "chip range-chip", "data-v": v, "aria-pressed": String(v === s.range) }, l)));
    this.from = el("input", { type: "date", value: s.from, "aria-label": "From" });
    this.to = el("input", { type: "date", value: s.to, "aria-label": "To" });
    this.refresh = el("button", { type: "button", class: "btn btn-ghost" }, "Refresh");
    this.csv = el("button", { type: "button", class: "btn btn-ghost" }, "Campaigns CSV");
    this.banner = el("div", { class: "ma-banner", role: "alert", hidden: "" });
    this.body = el("div", {});
    this.root.replaceChildren(
      el("div", { class: "range-row ma-filters" },
        this.presets,
        el("label", { class: "ma-field" }, el("span", {}, "From"), this.from),
        el("label", { class: "ma-field" }, el("span", {}, "To"), this.to),
        el("div", { class: "ma-actions" }, this.csv, this.refresh)),
      this.banner, this.body);

    this.presets.addEventListener("click", (e) => {
      const b = e.target.closest("[data-v]");
      if (!b) return;
      s.range = b.dataset.v;
      Object.assign(s, rangeFor(s.range));
      this.from.value = s.from; this.to.value = s.to;
      this.load();
    });
    for (const [input, key] of [[this.from, "from"], [this.to, "to"]]) {
      input.addEventListener("change", () => {
        if (!input.value) return;
        s[key] = input.value; s.range = null;
        this.load();
      });
    }
    this.refresh.addEventListener("click", () => this.load());
    this.csv.addEventListener("click", () => this.downloadCsv());
  }

  async load() {
    const s = this.state;
    const seq = ++s.seq;
    s.loading = true; this.chrome();
    try {
      const p = new URLSearchParams({ from: s.from, to: s.to });
      const res = await fetch(`/api/meta-ads/${encodeURIComponent(this.client)}/summary?${p}`, { headers: { Accept: "application/json" }, cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (seq !== s.seq) return;
      if (data.error === "not_connected") { s.notConnected = true; s.error = null; return; }
      s.notConnected = false;
      if (!res.ok || !data.available) throw new Error(data.reason || (data.error === "bad_dates" ? "The From date is after the To date." : "The server said " + res.status));
      s.data = data; s.error = null;
    } catch (e) {
      if (seq === s.seq) s.error = e.message;
    } finally {
      if (seq === s.seq) { s.loading = false; this.chrome(); this.render(); }
    }
  }

  chrome() {
    const s = this.state;
    this.presets.querySelectorAll("[data-v]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.v === s.range)));
    this.refresh.disabled = s.loading;
    this.refresh.textContent = s.loading ? "Loading…" : "Refresh";
    this.csv.hidden = !s.data || s.notConnected;
    this.banner.hidden = !s.error;
    this.banner.textContent = s.error ? "Couldn't load Meta's figures: " + s.error : "";
  }

  render() {
    const s = this.state;
    if (s.notConnected) return this.body.replaceChildren(notConnected());
    const d = s.data;
    if (!d) return this.body.replaceChildren(el("div", { class: "chart-card ma-empty" }, s.loading ? "Asking Meta…" : "No figures yet."));
    const stale = d.range.since !== s.from || d.range.until !== s.to;
    this.body.replaceChildren(
      el("p", { class: "ma-note" },
        `Meta's own figures for ${shortDay(d.range.since)} to ${shortDay(d.range.until)}`,
        d.account.metaName ? ` · ad account "${d.account.metaName}"` : "",
        ` · updated ${timeOf(d.fetchedAt)}`, stale ? " (loading the new dates…)" : ""),
      this.kpis(d), this.chart(d), this.campaignTable(d), this.adTable(d), this.websiteList(d),
      el("p", { class: "ma-note ma-foot" },
        "Leads are Instant Form leads as Meta counts them. Meta's website conversions are the account's custom conversions (such as a thank-you page), attributed with each campaign's own setting, which usually includes people who only saw an ad (1-day view).",
        d.website ? " Website enquiries and guide downloads are the website's own records: visits that arrived through one of these ads (matched by the campaign and ad names in each ad's link tags) and then sent the enquiry form or downloaded the guide on that visit." : ""));
  }

  kpis(d) {
    const t = d.totals;
    const kpi = (label, value, sub, cls) =>
      el("div", { class: "ma-kpi" + (cls ? " " + cls : "") }, el("div", { class: "v" }, value), el("div", { class: "l" }, label), sub ? el("div", { class: "s" }, sub) : null);
    return el("section", { class: "ma-kpis", "aria-label": "Headline figures" },
      kpi("Spent", gbp(t.spend), t.linkClicks ? orDash(t.cpc, (v) => gbp(v) + " per link click") : null),
      d.website ? [
        kpi("Website enquiries", int(d.website.enquiries), orDash(d.website.costPerEnquiry, (v) => gbp(v) + " each · our records"), "ma-total"),
        kpi("Guide downloads", int(d.website.downloads), "our records", "ma-total"),
        kpi("Website visits from ads", int(d.website.visits), t.linkClicks ? Math.round((d.website.visits / t.linkClicks) * 100) + "% of link clicks" : null),
      ] : null,
      !d.website || t.leads ? kpi("Leads", int(t.leads), orDash(t.costPerLead, (v) => gbp(v) + " each"), "ma-total") : null,
      d.conversions.map((c) => kpi(c.name, int(c.count), orDash(c.costEach, (v) => gbp(v) + " each · " + (d.website ? "Meta's estimate" : "website")), d.website ? null : "ma-total")),
      kpi("Reach", int(t.reach), t.frequency ? `seen ${t.frequency}× each` : "people who saw an ad"),
      kpi("Impressions", int(t.impressions), orDash(t.cpm, (v) => gbp(v) + " per 1,000")),
      kpi("Link clicks", int(t.linkClicks), orDash(t.ctr, (v) => v.toFixed(2) + "% CTR")),
      t.landingPageViews ? kpi("Landing page views", int(t.landingPageViews), t.linkClicks ? Math.round((t.landingPageViews / t.linkClicks) * 100) + "% of link clicks" : null) : null);
  }

  chart(d) {
    const s = this.state;
    const metrics = d.website ? [METRICS[0], ["webEnquiries", "Website enquiries", (v) => int(v)], ...METRICS.slice(1)] : METRICS;
    const [key, label] = metrics.find((m) => m[0] === s.metric) || metrics[0];
    const days = d.website ? d.daily.map((r) => ({ ...r, webEnquiries: (d.website.daily[r.date] || {}).enquiries || 0 })) : d.daily;
    const values = days.map((r) => r[key] || 0);
    const total = values.reduce((a, b) => a + b, 0);
    const chips = el("div", { class: "chip-group", role: "group", "aria-label": "Chart figure" },
      metrics.map(([k, l]) => el("button", {
        type: "button", class: "chip", "aria-pressed": String(k === key),
        onclick: () => { s.metric = k; this.render(); },
      }, l)));
    const wrap = el("div", { class: "ma-chart" });
    const today = londonDay();
    const partial = days.findIndex((r) => r.date === today);
    wrap.innerHTML = columnChart(days.map((r) => shortDay(r.date)), values, {
      height: 230, labelEvery: Math.max(1, Math.ceil(days.length / 10)), axisFont: 11, title: `${label} per day`, partialIndex: partial,
    });
    return el("div", { class: "chart-card" },
      el("div", { class: "chart-card-head" }, el("h2", {}, `${label} per day`), el("span", { class: "ma-muted" }, `${key === "spend" ? gbp0(total) : int(total)} in total`, partial >= 0 ? " · today so far in lighter purple" : "")),
      chips, wrap);
  }

  campaignTable(d) {
    if (!d.campaigns.length) return el("div", { class: "chart-card ma-empty" }, "No campaigns ran in these dates.");
    const hasConv = d.campaigns.some((c) => c.conversions);
    const w = d.website;
    const cols = [["Campaign"], ["Budget", 1], ["Spent", 1], ["Reach", 1], ["Link clicks", 1], ["CTR", 1]];
    if (w) cols.push(["Enquiries", 1], ["Cost per enquiry", 1], ["Guide downloads", 1]);
    else cols.push(["Leads", 1], ["Cost per lead", 1]);
    if (hasConv) cols.push([w ? "Meta est. conv." : "Website conv.", 1]);
    const wc = (id) => (w && w.byCampaign[id]) || { enquiries: 0, downloads: 0 };
    return el("div", { class: "chart-card ma-table-card" },
      el("div", { class: "chart-card-head" }, el("h2", {}, "Campaigns"), el("span", { class: "ma-muted" }, `${d.campaigns.filter((c) => c.status === "ACTIVE").length} live`)),
      table(cols, d.campaigns.map((c) => [
        el("div", {}, c.name, el("div", { class: "ma-sub" }, statusPill(c.status), c.objective ? " " + (OBJECTIVE[c.objective] || c.objective) : "")),
        c.budget ? `${gbp0(c.budget.amount)}${c.budget.per === "day" ? "/day" : " total"}` : "–",
        gbp(c.spend), int(c.reach), int(c.linkClicks), orDash(c.ctr, (v) => v.toFixed(2) + "%"),
        ...(w ? [int(wc(c.id).enquiries), wc(c.id).enquiries ? gbp(c.spend / wc(c.id).enquiries) : "–", int(wc(c.id).downloads)]
          : [int(c.leads), orDash(c.costPerLead, gbp)]),
        ...(hasConv ? [int(c.conversions)] : []),
      ])));
  }

  adTable(d) {
    if (!d.ads.length) return null;
    const hasConv = d.ads.some((a) => a.conversions);
    const w = d.website;
    const cols = [["Ad"], ["Spent", 1], ["Impressions", 1], ["Link clicks", 1], ["CTR", 1]];
    if (w) cols.push(["Enquiries", 1], ["Cost per enquiry", 1], ["Guide downloads", 1]);
    else cols.push(["Leads", 1], ["Cost per lead", 1]);
    if (hasConv) cols.push([w ? "Meta est. conv." : "Website conv.", 1]);
    const wa = (id) => (w && w.byAd[id]) || { enquiries: 0, downloads: 0 };
    return el("div", { class: "chart-card ma-table-card" },
      el("div", { class: "chart-card-head" }, el("h2", {}, "Ads"), el("span", { class: "ma-muted" }, `${d.ads.length} with delivery, most spend first`)),
      table(cols, d.ads.map((a) => [
        el("div", {}, a.name, el("div", { class: "ma-sub" }, [a.campaign, a.adset].filter(Boolean).join(" · "))),
        gbp(a.spend), int(a.impressions), int(a.linkClicks), orDash(a.ctr, (v) => v.toFixed(2) + "%"),
        ...(w ? [int(wa(a.id).enquiries), wa(a.id).enquiries ? gbp(a.spend / wa(a.id).enquiries) : "–", int(wa(a.id).downloads)]
          : [int(a.leads), orDash(a.costPerLead, gbp)]),
        ...(hasConv ? [int(a.conversions)] : []),
      ])));
  }

  websiteList(d) {
    const w = d.website;
    if (!w) return null;
    const campName = new Map(d.campaigns.map((c) => [c.id, c.name]));
    const adName = new Map(d.ads.map((a) => [String(a.id), a.name]));
    const when = (ms) => new Intl.DateTimeFormat("en-GB", { timeZone: TZ, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(ms));
    const organic = w.organic.enquiries + w.organic.downloads;
    return el("div", { class: "chart-card ma-table-card" },
      el("div", { class: "chart-card-head" }, el("h2", {}, "Website enquiries from these ads"),
        el("span", { class: "ma-muted" }, `${int(w.enquiries)} ${w.enquiries === 1 ? "enquiry" : "enquiries"} · ${int(w.downloads)} guide ${w.downloads === 1 ? "download" : "downloads"}`)),
      w.list.length
        ? table([["When"], ["Type"], ["Who"], ["Campaign and ad"]], w.list.map((r) => [
            when(r.ts), r.form === "guide" ? "Guide download" : "Enquiry",
            [r.name, r.company].filter(Boolean).join(" · ") || "–",
            el("div", {}, r.campaignId ? (campName.get(r.campaignId) || r.campaign || r.source) : "Other Meta ads",
              el("div", { class: "ma-sub" }, r.adId ? (adName.get(String(r.adId)) || r.medium) : (r.medium && r.medium !== "paid" ? r.medium : ""))),
          ]))
        : el("p", { class: "ma-muted ma-pad" }, "No website enquiries or guide downloads came from these ads in these dates."),
      organic ? el("p", { class: "ma-note ma-pad" }, `Not counted above: ${int(w.organic.enquiries)} ${w.organic.enquiries === 1 ? "enquiry" : "enquiries"} and ${int(w.organic.downloads)} guide ${w.organic.downloads === 1 ? "download" : "downloads"} from unpaid Facebook and Instagram visits (posts, profile links).`) : null);
  }

  downloadCsv() {
    const d = this.state.data;
    if (!d) return;
    const w = d.website;
    const head = ["Campaign", "Status", "Objective", "Spent (GBP)", "Reach", "Impressions", "Link clicks", "CTR %", "Leads", "Cost per lead", "Website conversions (Meta)"];
    if (w) head.push("Website visits (our records)", "Website enquiries (our records)", "Guide downloads (our records)");
    const rows = d.campaigns.map((c) => {
      const row = [c.name, (STATUS[c.status] || [c.status || ""])[0], OBJECTIVE[c.objective] || c.objective || "",
        c.spend, c.reach, c.impressions, c.linkClicks, c.ctr ?? "", c.leads, c.costPerLead ?? "", c.conversions];
      if (w) { const x = w.byCampaign[c.id] || { visits: 0, enquiries: 0, downloads: 0 }; row.push(x.visits, x.enquiries, x.downloads); }
      return row;
    });
    // Defuse cells that a spreadsheet would read as a formula.
    const cell = (v) => { let x = String(v ?? ""); if (/^[=+\-@\t\r]/.test(x)) x = "'" + x; return /[",\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x; };
    const csv = [head, ...rows].map((r) => r.map(cell).join(",")).join("\r\n");
    const a = el("a", { href: URL.createObjectURL(new Blob([csv], { type: "text/csv" })), download: `${this.client}-meta-campaigns-${d.range.since}-to-${d.range.until}.csv` });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
}

function statusPill(status) {
  const [label, tone] = STATUS[status] || [status ? status.toLowerCase().replace(/_/g, " ") : "–", "off"];
  return el("span", { class: "ma-pill ma-" + tone }, label);
}

function table(cols, rows) {
  return el("div", { class: "ma-table-wrap" }, el("table", { class: "ma-table" },
    el("thead", {}, el("tr", {}, cols.map(([h, n]) => el("th", { class: n ? "ma-num" : null }, h)))),
    el("tbody", {}, rows.map((r) => el("tr", {}, r.map((v, i) => el("td", { "data-label": cols[i][0], class: cols[i][1] ? "ma-num" : null }, el("div", {}, v))))))));
}

function notConnected() {
  return el("div", { class: "chart-card ma-setup" },
    el("h2", {}, "Not connected to Meta yet"),
    el("p", {}, "This board reads the client's ad account straight from Meta. It needs a Meta system-user token saved on The Pond as the secret META_ADS_TOKEN, and the ad account assigned to that system user with View performance."),
    el("pre", {}, "npx wrangler secret put META_ADS_TOKEN --name campaign-planning-platform"));
}

window.MetaAds = { show };
