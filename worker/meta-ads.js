// Paid Socials → Meta ad boards (Leapfrog Advertising and Elite Refinishing Co.).
// Reads the client's ad account straight from Meta's Marketing API (Insights), so there's no
// database and nothing to keep in sync: every load asks Meta for the chosen dates.
//
//   GET /api/meta-ads/:client/summary?from=YYYY-MM-DD&to=YYYY-MM-DD
//     -> { available, account, range, totals, daily, conversions, campaigns, ads }
//
// Config (Worker secrets, `wrangler secret put … --name campaign-planning-platform`, type Secret so
// Git deploys keep them):
//   META_ADS_TOKEN   a system-user token from Leapfrog's business with ads_read/ads_management.
//                    Each client's ad account must be assigned to that system user
//                    (Business settings > Users > System users > Assign assets > "View performance").
//   META_APP_SECRET  optional; when set every call carries appsecret_proof (needed if the app has
//                    "Require app secret" switched on).
// Until META_ADS_TOKEN is set the tab shows a "not connected yet" message.

import { json, requireAccess } from "./utils.js";

// One entry per client board. `account` is the numeric ad account id (without act_).
export const META_CLIENTS = {
  // website: also count leapfrogadvertising.com's own enquiries and guide downloads from these ads
  // (web_* tables in this D1, written by the website's Worker), matched by the utm tags on each ad.
  leapfrog: { name: "Leapfrog Advertising", account: "1346586610249286", website: true },
  // conversions: which custom conversions count (default all). Cariad's "Thank you page visitors" and
  // "Form Submissions - YCBM" are the same booking seen twice, so only the YCBM one counts.
  cariad: { name: "Cariad Mortgage Solutions", account: "1777673223440520", conversions: ["1768432244411334"], conversionLabel: "Bookings (Meta's estimate)" },
  elite: { name: "Elite Refinishing Co.", account: "1427658725714830" },
};

const GRAPH = "https://graph.facebook.com";
const DEFAULT_VERSION = "v27.0";
const TIMEOUT_MS = 20000;
const MAX_PAGES = 20;
const MAX_DAYS = 800;

export async function handleMetaAds(request, env, pathname) {
  if (!pathname.startsWith("/api/meta-ads/")) return null;
  // Behind Cloudflare Access in production; DEV_LOCAL_EMAIL is only ever set by `wrangler dev --var`.
  if (!(requireAccess(request) || env.DEV_LOCAL_EMAIL)) return json({ error: "unauthorised" }, 401);

  const m = pathname.match(/^\/api\/meta-ads\/([a-z0-9-]{1,40})\/summary$/);
  if (!m || request.method !== "GET") return json({ error: "not found" }, 404);
  const client = META_CLIENTS[m[1]];
  if (!client) return json({ error: "not found" }, 404);
  if (!env.META_ADS_TOKEN) return noStore(json({ error: "not_connected" }, 503));

  const url = new URL(request.url);
  const range = readRange(url.searchParams.get("from"), url.searchParams.get("to"));
  if (!range) return json({ error: "bad_dates" }, 400);

  try {
    const summary = await fetchSummary(env, client, range);
    if (client.website) summary.website = await websiteFromAds(env.DB, range, summary).catch(() => null);
    delete summary.allCampaigns;
    return noStore(json({ available: true, ...summary }));
  } catch (e) {
    if (e instanceof MetaError) return noStore(json({ error: "meta", reason: e.message, code: e.code }, 502));
    return noStore(json({ error: "unreachable", reason: e.name === "TimeoutError" ? "Meta took too long to answer" : "Couldn't reach Meta" }, 502));
  }
}

// ----------------------------------------------------------------------------- dates
const isDay = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + "T00:00:00Z"));
const londonToday = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const addDays = (day, n) => new Date(Date.parse(day + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);

// Both ends inclusive. No dates = last 30 days. Meta keeps ~37 months; we cap the span instead.
export function readRange(from, to) {
  const today = londonToday();
  const until = isDay(to) ? (to > today ? today : to) : today;
  let since = isDay(from) ? from : addDays(until, -29);
  if (since > until) return null;
  if (Date.parse(until) - Date.parse(since) > MAX_DAYS * 864e5) since = addDays(until, -MAX_DAYS);
  return { since, until };
}

// ----------------------------------------------------------------------------- Meta
export class MetaError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

async function appsecretProof(token, secret) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Plain-English reasons for the errors we expect, so the tab says what to fix.
function explain(err) {
  const code = err && err.code;
  const sub = err && err.error_subcode;
  if (code === 190) return "The Meta token has expired or been revoked. Make a new system-user token and update META_ADS_TOKEN.";
  if (code === 200 || code === 10 || code === 100 && /permission|access/i.test(err.message || ""))
    return "Meta refused access to this ad account. Assign it to the system user behind META_ADS_TOKEN (Business settings > System users > Assign assets > View performance).";
  if (code === 4 || code === 17 || code === 32 || code === 613 || code === 80004) return "Meta's rate limit was hit. Try again in a few minutes.";
  if (sub === 1487534) return "Meta says the date range is too long.";
  return (err && err.message) || "Meta returned an error.";
}

// Local testing only: `wrangler dev --var META_GRAPH_BASE:http://localhost:<port>` points at a mock.
// Anything other than a localhost URL is ignored, so the token can only ever go to Meta.
function graphBase(env) {
  const b = env.META_GRAPH_BASE || "";
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(b) ? b : GRAPH;
}

function makeGraph(env) {
  const version = env.META_GRAPH_VERSION || DEFAULT_VERSION;
  const base = graphBase(env);
  let proof = null;
  return async function graph(path, params) {
    if (env.META_APP_SECRET && proof === null) proof = await appsecretProof(env.META_ADS_TOKEN, env.META_APP_SECRET);
    const u = new URL(`${base}/${version}/${path}`);
    for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, typeof v === "string" ? v : JSON.stringify(v));
    if (proof) u.searchParams.set("appsecret_proof", proof);
    const rows = [];
    let next = u.toString();
    for (let page = 0; next && page < MAX_PAGES; page++) {
      // Token in a header, not the URL, so it never lands in a log line.
      const res = await fetch(next, { headers: { Authorization: `Bearer ${env.META_ADS_TOKEN}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.error) throw new MetaError(explain(body.error), body.error ? body.error.code : res.status);
      if (!Array.isArray(body.data)) return body; // a single object (the account itself)
      rows.push(...body.data);
      next = body.paging && body.paging.next ? body.paging.next : null;
    }
    return rows;
  };
}

// ----------------------------------------------------------------------------- maths
const num = (v) => Number(v ?? 0) || 0;
const round = (n, dp = 2) => Math.round(n * 10 ** dp) / 10 ** dp;
const per = (a, b, dp = 2) => (b ? round(a / b, dp) : null);
const pick = (actions, type) => num((actions || []).find((a) => a.action_type === type)?.value);

// Instant Form leads ("onsite_conversion.lead_grouped" when Meta reports it, else "lead", which also
// includes website Lead pixel events). Website conversions are the account's custom conversions,
// counted separately below, so nothing is added twice.
const leadsOf = (actions) => pick(actions, "onsite_conversion.lead_grouped") || pick(actions, "lead");

function metrics(r, customIds) {
  const spend = num(r.spend), impressions = num(r.impressions), linkClicks = num(r.inline_link_clicks);
  const leads = leadsOf(r.actions);
  const custom = {};
  let conversions = 0;
  for (const id of customIds) {
    const v = pick(r.actions, `offsite_conversion.custom.${id}`);
    if (v) { custom[id] = v; conversions += v; }
  }
  return {
    spend: round(spend), impressions, reach: num(r.reach), clicks: num(r.clicks), linkClicks,
    landingPageViews: pick(r.actions, "landing_page_view"),
    ctr: per(linkClicks * 100, impressions), cpc: per(spend, linkClicks), cpm: per(spend * 1000, impressions),
    leads, costPerLead: per(spend, leads), custom, conversions, costPerConversion: per(spend, conversions),
  };
}

export async function fetchSummary(env, client, range) {
  const graph = makeGraph(env);
  const act = `act_${client.account}`;
  const common = "spend,impressions,clicks,inline_link_clicks,actions";
  const ins = (level, fields, extra) => graph(`${act}/insights`, { level, fields, time_range: range, limit: "500", ...extra });

  const [account, customConversions, campaignsInfo, totalsRows, dailyRows, campaignRows, adRows] = await Promise.all([
    graph(act, { fields: "name,currency,timezone_name,account_status" }),
    graph(`${act}/customconversions`, { fields: "id,name", limit: "200" }).catch(() => []),
    graph(`${act}/campaigns`, { fields: "id,name,effective_status,objective,daily_budget,lifetime_budget,start_time,stop_time", limit: "200" }),
    ins("account", `${common},reach,frequency`),
    ins("account", common, { time_increment: "1" }),
    ins("campaign", `campaign_id,campaign_name,${common},reach,frequency`),
    ins("ad", `ad_id,ad_name,adset_name,campaign_id,campaign_name,${common}`),
  ]);

  const customIds = (customConversions || []).map((c) => String(c.id))
    .filter((id) => !client.conversions || client.conversions.includes(id));
  const t = totalsRows[0] || {};
  const totals = { ...metrics(t, customIds), frequency: t.frequency ? round(num(t.frequency)) : null };

  // Every day in the range, including days with no delivery (Meta leaves those out).
  const byDay = new Map(dailyRows.map((r) => [r.date_start, r]));
  const daily = [];
  for (let d = range.since; d <= range.until; d = addDays(d, 1)) {
    const m = metrics(byDay.get(d) || {}, customIds);
    daily.push({ date: d, spend: m.spend, impressions: m.impressions, linkClicks: m.linkClicks, leads: m.leads, conversions: m.conversions });
  }

  // Custom conversions that actually happened in this range, by name.
  const conversions = (customConversions || [])
    .filter((c) => customIds.includes(String(c.id)))
    .map((c) => ({ id: String(c.id), name: client.conversionLabel || c.name, count: totals.custom[String(c.id)] || 0 }))
    .filter((c) => c.count > 0)
    .sort((a, b) => b.count - a.count)
    .map((c) => ({ ...c, costEach: per(totals.spend, c.count) }));

  // Campaign rows: every campaign that's live now OR had delivery in the range.
  const info = new Map(campaignsInfo.map((c) => [String(c.id), c]));
  const seen = new Set();
  const campaigns = campaignRows.map((r) => {
    seen.add(String(r.campaign_id));
    return campaignRow(info.get(String(r.campaign_id)), r, customIds);
  });
  for (const c of campaignsInfo) {
    if (!seen.has(String(c.id)) && c.effective_status === "ACTIVE") campaigns.push(campaignRow(c, { campaign_id: c.id, campaign_name: c.name }, customIds));
  }
  campaigns.sort((a, b) => (b.status === "ACTIVE") - (a.status === "ACTIVE") || b.spend - a.spend);

  const ads = adRows
    .map((r) => ({ id: r.ad_id, name: r.ad_name || r.ad_id, adset: r.adset_name || "", campaign: r.campaign_name || "", campaignId: String(r.campaign_id || ""), ...strip(metrics(r, customIds)) }))
    .filter((a) => a.spend > 0 || a.impressions > 0)
    .sort((a, b) => b.spend - a.spend);

  return {
    account: { id: client.account, name: client.name, metaName: account.name || "", currency: account.currency || "GBP", timezone: account.timezone_name || "", status: account.account_status ?? null },
    range, totals: strip(totals), daily, conversions, campaigns, ads, fetchedAt: new Date().toISOString(),
    // Names of every campaign in the account (not only those with delivery), for matching website visits.
    allCampaigns: campaignsInfo.map((c) => ({ id: String(c.id), name: c.name || "" })),
  };
}

// ----------------------------------------------------------------------------- website conversions
// The website records each visit's utm tags. Leapfrog's ads use one of two tag sets:
//   utm_source={{campaign.name}} & utm_medium={{ad.name}} & utm_campaign=<campaign name>
//   utm_source=facebook & utm_medium=paid & utm_campaign=<campaign name>
// so a visit belongs to a campaign when its utm_campaign (or utm_source) is that campaign's name, and to
// an ad when its utm_medium is the name of an ad in that campaign. Paid Social visits from Facebook or
// Instagram whose campaign name doesn't match (renamed since) still count, under "Other Meta ads".
const norm = (v) => String(v || "").toLowerCase().replace(/[\u2012-\u2015]/g, "-").replace(/\+/g, " ").replace(/\s+/g, " ").trim();
const META_SOURCE = /facebook|instagram|^fb$|^ig$|^meta$/;

function ukOffsetMs(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(ms / 60000) * 60000;
}
const ukMidnight = (day) => { const g = Date.parse(`${day}T00:00:00Z`); return g - ukOffsetMs(g); };
const ukDayOf = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(ms));

export function matchMetaVisit(r, campaignsByName, adsByName) {
  const source = norm(r.source);
  let campaignId = campaignsByName.get(norm(r.campaign)) || campaignsByName.get(source) || null;
  let adId = null;
  const ads = adsByName.get(norm(r.medium)) || [];
  const ad = ads.find((a) => !campaignId || a.campaignId === campaignId) || null;
  if (ad && (campaignId || ads.length === 1)) { adId = ad.id; campaignId = campaignId || ad.campaignId; }
  const paidMeta = r.channel === "Paid Social" && META_SOURCE.test(source);
  if (!campaignId && !paidMeta) return null;
  return { campaignId, adId };
}

async function websiteFromAds(db, range, summary) {
  if (!db) return null;
  const start = ukMidnight(range.since), end = ukMidnight(addDays(range.until, 1));
  const campaignsByName = new Map();
  for (const c of [...summary.allCampaigns, ...summary.campaigns]) if (c.name && !campaignsByName.has(norm(c.name))) campaignsByName.set(norm(c.name), c.id);
  const adsByName = new Map();
  for (const a of summary.ads) {
    const k = norm(a.name);
    if (!adsByName.has(k)) adsByName.set(k, []);
    adsByName.get(k).push({ id: String(a.id), campaignId: a.campaignId });
  }

  let sessions, convs;
  try {
    [sessions, convs] = await Promise.all([
      db.prepare(`SELECT channel, source, medium, campaign FROM web_sessions WHERE started_at >= ? AND started_at < ?`).bind(start, end).all(),
      db.prepare(`SELECT ts, form, page, name, company, channel, source, medium, campaign FROM web_conversions WHERE ts >= ? AND ts < ? ORDER BY ts DESC`).bind(start, end).all(),
    ]);
  } catch (e) {
    if (/no such table/i.test(String(e && e.message))) return null; // website analytics not set up here
    throw e;
  }

  const blank = () => ({ visits: 0, enquiries: 0, downloads: 0 });
  const byCampaign = {}, byAd = {}, totals = blank(), organic = { visits: 0, enquiries: 0, downloads: 0 };
  const bump = (o, k) => { o[k] += 1; };
  const daily = {};
  for (const r of sessions.results || []) {
    const m = matchMetaVisit(r, campaignsByName, adsByName);
    if (!m) { if (r.channel === "Organic Social" && META_SOURCE.test(norm(r.source))) organic.visits++; continue; }
    bump(totals, "visits");
    bump(byCampaign[m.campaignId || "other"] ||= blank(), "visits");
    if (m.adId) bump(byAd[m.adId] ||= blank(), "visits");
  }
  const list = [];
  for (const r of convs.results || []) {
    const kind = r.form === "guide" ? "downloads" : "enquiries";
    const m = matchMetaVisit(r, campaignsByName, adsByName);
    if (!m) { if (r.channel === "Organic Social" && META_SOURCE.test(norm(r.source))) organic[kind]++; continue; }
    bump(totals, kind);
    bump(byCampaign[m.campaignId || "other"] ||= blank(), kind);
    if (m.adId) bump(byAd[m.adId] ||= blank(), kind);
    const day = ukDayOf(r.ts);
    (daily[day] ||= blank())[kind]++;
    list.push({ ts: r.ts, form: r.form, page: r.page || "", name: r.name || "", company: r.company || "",
      campaignId: m.campaignId, adId: m.adId, source: r.source || "", medium: r.medium || "", campaign: r.campaign || "" });
  }
  const spend = summary.totals.spend;
  return {
    ...totals, costPerEnquiry: per(spend, totals.enquiries), costPerConversion: per(spend, totals.enquiries + totals.downloads),
    byCampaign, byAd, daily, list: list.slice(0, 500), organic,
  };
}

function campaignRow(info, r, customIds) {
  const budget = info && (info.daily_budget ? { amount: num(info.daily_budget) / 100, per: "day" } : info.lifetime_budget ? { amount: num(info.lifetime_budget) / 100, per: "lifetime" } : null);
  return {
    id: String(r.campaign_id), name: r.campaign_name || (info && info.name) || "",
    status: info ? info.effective_status : null, objective: info ? info.objective : null, budget,
    ...strip(metrics(r, customIds)), frequency: r.frequency ? round(num(r.frequency)) : null,
  };
}

// The per-conversion breakdown is only needed for the totals.
function strip(m) { const { custom, ...rest } = m; return rest; }

function noStore(res) {
  res.headers.set("cache-control", "no-store");
  return res;
}
