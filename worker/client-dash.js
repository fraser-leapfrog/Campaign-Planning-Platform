// Paid Socials → live client dashboards: one password-protected page per client (not Leapfrog's own
// account), with the client's logo and main colour. Figures are Meta's, asked for live (cached for a
// few minutes); Cariad's page also shows its bookings and leads from the cariad-lead-booker Worker.
//
//   Internal (behind Cloudflare Access, from the Paid Socials sub-tabs):
//     GET /api/client-dash/:client    settings: { enabled, slug, public_url, path, has_password, password, colour, has_logo }
//       (password: Fraser wants the team to be able to see and copy it here, so a readable copy is kept in
//       password_plain next to the hash the sign-in checks. Only this Access-protected route ever returns it.)
//     PUT /api/client-dash/:client    { enabled?, password?, slug?, colour?, logo? (data: URL, or null to remove) }
//
//   Public, for clients: https://leapfrogadvertising.com/reports/<slug> (the same addresses as the Billboard
//   client links; worker/share.js hands any slug found here to dashboardApi). The page is public/client/dash.html.
//     GET  /client/api/<slug>?from=&to=   the figures (needs the session cookie)
//     POST /client/api/<slug>/login       { password } -> session cookie (30 days)
//     POST /client/api/<slug>/logout
//     GET  /client/api/<slug>/photo       the client's logo (public: it's shown on the sign-in screen)

import { json, requireAccess } from "./utils.js";
import { META_CLIENTS, fetchSummary, readRange, MetaError } from "./meta-ads.js";
import {
  HttpError, SESSION_DAYS, MAX_FAILED_LOGINS, PUBLIC_BASE, SLUG_RULE, defaultSlug, hashPassword, checkPassword,
  sessionSig, cookieName, sameBytes, enc, clientJson, ensureShareSchema,
} from "./share.js";

// Which Paid Socials accounts get a client dashboard. Leapfrog's own account never does.
export const DASH_CLIENTS = {
  cariad: { name: "Cariad Mortgage Solutions", bookings: true },
  elite: { name: "Elite Refinishing Co." },
};

const DEFAULT_COLOUR = "#5b2a86";
const COLOUR = /^#[0-9a-f]{6}$/i;
const LOGO = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/;
const MAX_LOGO_CHARS = 700_000;        // ~500 KB image; the browser shrinks uploads well below this
const CACHE_MINUTES = 10;
const TIMEOUT_MS = 15000;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS client_dashboards (
     client TEXT PRIMARY KEY,
     slug TEXT UNIQUE,
     password TEXT,
     enabled INTEGER NOT NULL DEFAULT 0,
     colour TEXT,
     logo TEXT,
     logo_updated_at TEXT,
     updated_at TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS client_dash_cache (key TEXT PRIMARY KEY, data TEXT NOT NULL, at INTEGER NOT NULL)`,
];
let schemaReady = false;
async function ensureDashSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  try { await env.DB.prepare("ALTER TABLE client_dashboards ADD COLUMN password_plain TEXT").run(); }
  catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
  schemaReady = true;
}

export async function findDashboard(env, slug) {
  await ensureDashSchema(env);
  const row = await env.DB.prepare("SELECT * FROM client_dashboards WHERE slug=? AND enabled=1").bind(String(slug).toLowerCase()).first();
  return row && DASH_CLIENTS[row.client] ? row : null;
}

export async function slugTakenByDashboard(env, slug) {
  await ensureDashSchema(env);
  return !!(await env.DB.prepare("SELECT 1 FROM client_dashboards WHERE slug=?").bind(slug).first());
}

// --------------------------------------------------------------------------- internal settings
export async function handleClientDashAdmin(request, env, pathname) {
  const m = pathname.match(/^\/api\/client-dash\/([a-z0-9-]{1,40})$/);
  if (!m) return null;
  if (!(requireAccess(request) || env.DEV_LOCAL_EMAIL)) return json({ error: "unauthorised" }, 401);
  // The Paid Socials clients a Billboard report can show as a second tab on its client link.
  if (m[1] === "list" && request.method === "GET") {
    return noStore(json(Object.entries(DASH_CLIENTS).map(([client, c]) => ({ client, name: c.name }))));
  }
  const client = m[1];
  if (!DASH_CLIENTS[client]) return json({ error: "not found" }, 404);
  try {
    await ensureShareSchema(env);
    await ensureDashSchema(env);
    const load = () => env.DB.prepare("SELECT * FROM client_dashboards WHERE client=?").bind(client).first();
    let row = await load();

    if (request.method === "GET") return noStore(json(settings(client, row)));
    if (request.method !== "PUT") return json({ error: "not found" }, 404);
    // A custom header can't be sent cross-site without a CORS preflight, so other sites can't change this.
    if (request.headers.get("X-Requested-With") !== "pond") return json({ error: "refused" }, 403);

    let b;
    try { b = await request.json(); } catch (_) { throw new HttpError("Bad JSON", 400); }
    const cur = row || { slug: null, password: null, password_plain: null, enabled: 0, colour: null, logo: null, logo_updated_at: null };
    const next = { ...cur };

    if (typeof b.password === "string" && b.password.trim()) {
      if (b.password.trim().length < 6) throw new HttpError("Use at least 6 characters for the password.", 400);
      next.password = await hashPassword(b.password.trim());
      next.password_plain = b.password.trim();
    }
    if (typeof b.slug === "string" && b.slug.trim()) {
      const slug = b.slug.trim().toLowerCase();
      if (!SLUG_RULE.test(slug)) throw new HttpError("Use 4–60 lowercase letters, numbers and hyphens for the address (e.g. elite-refinishing).", 400);
      next.slug = slug;
    }
    if (!next.slug) next.slug = defaultSlug(DASH_CLIENTS[client].name);
    if (next.slug !== cur.slug) {
      const billboard = await env.DB.prepare("SELECT 1 FROM billboard_campaigns WHERE share_token=?").bind(next.slug).first();
      if (billboard) throw new HttpError("A Billboard report already uses that address. Try a different one.", 409);
    }
    if (b.colour !== undefined) {
      if (b.colour !== null && !COLOUR.test(String(b.colour))) throw new HttpError("Pick a colour like #5b2a86.", 400);
      next.colour = b.colour ? String(b.colour).toLowerCase() : null;
    }
    if (b.logo !== undefined) {
      if (b.logo === null) { next.logo = null; next.logo_updated_at = new Date().toISOString(); }
      else {
        const logo = String(b.logo);
        if (!LOGO.test(logo)) throw new HttpError("The logo must be a PNG, JPEG or WebP image.", 400);
        if (logo.length > MAX_LOGO_CHARS) throw new HttpError("That logo is too big. Try a smaller image (under 500 KB).", 400);
        next.logo = logo; next.logo_updated_at = new Date().toISOString();
      }
    }
    if (b.enabled !== undefined) next.enabled = b.enabled ? 1 : 0;
    if (next.enabled && !next.password) throw new HttpError("Set a password for the client first.", 400);

    try {
      await env.DB.prepare(`INSERT INTO client_dashboards (client, slug, password, password_plain, enabled, colour, logo, logo_updated_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(client) DO UPDATE SET slug=excluded.slug, password=excluded.password, password_plain=excluded.password_plain,
        enabled=excluded.enabled, colour=excluded.colour, logo=excluded.logo, logo_updated_at=excluded.logo_updated_at,
        updated_at=excluded.updated_at`)
        .bind(client, next.slug, next.password, next.password_plain ?? null, next.enabled, next.colour, next.logo, next.logo_updated_at, new Date().toISOString()).run();
    } catch (e) {
      if (String(e).includes("UNIQUE")) throw new HttpError("Another dashboard already uses that address. Try a different one.", 409);
      throw e;
    }
    row = await load();
    return noStore(json(settings(client, row)));
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    console.error("client dash admin error", e);
    return json({ error: `Something went wrong on the server: ${String((e && e.message) || e).slice(0, 300)}` }, 500);
  }
}

function settings(client, row) {
  return {
    client, name: DASH_CLIENTS[client].name,
    enabled: !!(row && row.enabled), has_password: !!(row && row.password),
    password: (row && row.password_plain) || null,   // null for a password set before copies were kept
    slug: (row && row.slug) || null,
    path: row && row.slug ? `/client/${row.slug}` : null,                 // preview on The Pond
    public_url: row && row.slug ? `${PUBLIC_BASE}/${row.slug}` : null,    // what the client gets
    colour: (row && row.colour) || DEFAULT_COLOUR, custom_colour: !!(row && row.colour),
    has_logo: !!(row && row.logo), logo: (row && row.logo) || null,
  };
}

// --------------------------------------------------------------------------- public
async function hasSession(env, request, row) {
  const cookies = Object.fromEntries((request.headers.get("Cookie") || "").split(/;\s*/).filter(Boolean)
    .map((c) => [c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1)]));
  const [exp, sig] = String(cookies[cookieName(row.slug)] || "").split(".");
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false;
  return sameBytes(enc.encode(sig), enc.encode(await sessionSig(env, row.slug, exp, row.password)));
}

export async function dashboardApi(request, env, row, action, base) {
  const slug = row.slug, m = request.method;
  if (!row.password) throw new HttpError("This link isn't active. Please ask Leapfrog Advertising for a new one.", 404);
  const client = DASH_CLIENTS[row.client];

  if (action === "/photo") {
    if (m !== "GET") throw new HttpError("Not found", 404);
    const mm = row.logo && row.logo.match(LOGO);
    if (!mm) throw new HttpError("No logo", 404);
    return new Response(Uint8Array.from(atob(mm[2]), (c) => c.charCodeAt(0)), {
      headers: { "content-type": `image/${mm[1]}`, "Cache-Control": "public, max-age=86400", "X-Robots-Tag": "noindex",
        "X-Content-Type-Options": "nosniff" } });
  }
  if (action === "/login") {
    if (m !== "POST") throw new HttpError("Not found", 404);
    const since = new Date(Date.now() - 15 * 60e3).toISOString();
    const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM billboard_share_attempts WHERE token=? AND at>?").bind(slug, since).first();
    if (n >= MAX_FAILED_LOGINS) throw new HttpError("Too many attempts. Please wait 15 minutes and try again.", 429);
    let password = "";
    try { password = String((await request.json()).password || ""); } catch (_) { /* empty */ }
    if (!password || !(await checkPassword(password, row.password))) {
      await env.DB.prepare("INSERT INTO billboard_share_attempts (token, at) VALUES (?,?)").bind(slug, new Date().toISOString()).run();
      throw new HttpError("That password isn't right.", 401);
    }
    const exp = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400;
    const value = `${exp}.${await sessionSig(env, slug, exp, row.password)}`;
    return clientJson({ ok: true }, 200, {
      "Set-Cookie": `${cookieName(slug)}=${value}; Path=${base}/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`,
    });
  }
  if (action === "/logout") {
    if (m !== "POST") throw new HttpError("Not found", 404);
    return clientJson({ ok: true }, 200, { "Set-Cookie": `${cookieName(slug)}=; Path=${base}/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` });
  }
  if (m !== "GET") throw new HttpError("Not found", 404);

  const brand = {
    client_name: client.name, colour: row.colour || DEFAULT_COLOUR,
    has_logo: !!row.logo, logo_v: row.logo_updated_at ? Date.parse(row.logo_updated_at) || 0 : 0,
  };
  if (!(await hasSession(env, request, row))) return clientJson({ needs_password: true, ...brand }, 401);

  const url = new URL(request.url);
  const range = readRange(url.searchParams.get("from"), url.searchParams.get("to"));
  if (!range) throw new HttpError("The From date is after the To date.", 400);
  return clientJson({ ...brand, ...(await socialFigures(env, row.client, range)) });
}

// Ad figures (and Cariad's bookings) for a date range: this page's, and the "Paid social" tab on a Billboard
// client link (worker/share.js) that has this client set.
export async function socialFigures(env, clientKey, range) {
  const client = DASH_CLIENTS[clientKey];
  const [meta, bookings] = await Promise.all([
    cached(env, `meta|${clientKey}|${range.since}|${range.until}`, () => metaFor(env, clientKey, range)),
    client.bookings ? cached(env, `cariad|${range.since}|${range.until}`, () => cariadFor(env, range)) : null,
  ]);
  return { range, meta, bookings, fetched_at: meta.fetched_at || new Date().toISOString() };
}

// The same client's logo and colour, as set on its Paid Socials dashboard (used on a Billboard link's tab).
export async function socialBrand(env, clientKey) {
  await ensureDashSchema(env);
  const row = await env.DB.prepare("SELECT colour, logo, logo_updated_at FROM client_dashboards WHERE client=?").bind(clientKey).first();
  return {
    client_name: DASH_CLIENTS[clientKey].name, colour: (row && row.colour) || DEFAULT_COLOUR,
    has_logo: !!(row && row.logo), logo_v: row && row.logo_updated_at ? Date.parse(row.logo_updated_at) || 0 : 0,
    logo: (row && row.logo) || null,
  };
}

export function logoResponse(logo) {
  const mm = logo && logo.match(LOGO);
  if (!mm) throw new HttpError("No logo", 404);
  return new Response(Uint8Array.from(atob(mm[2]), (c) => c.charCodeAt(0)), {
    headers: { "content-type": `image/${mm[1]}`, "Cache-Control": "public, max-age=86400", "X-Robots-Tag": "noindex",
      "X-Content-Type-Options": "nosniff" } });
}

// A few minutes' cache per client and date range, so a busy page doesn't keep asking Meta. Errors aren't cached.
async function cached(env, key, make) {
  const hit = await env.DB.prepare("SELECT data, at FROM client_dash_cache WHERE key=?").bind(key).first();
  if (hit && hit.at > Date.now() - CACHE_MINUTES * 60e3) return JSON.parse(hit.data);
  const data = await make();
  if (!data.error) {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO client_dash_cache (key, data, at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data, at=excluded.at")
        .bind(key, JSON.stringify(data), Date.now()),
      env.DB.prepare("DELETE FROM client_dash_cache WHERE at < ?").bind(Date.now() - 86400e3),
    ]);
  }
  return data;
}

// Meta's figures, cut down to what a client should see: no budgets, ids or account details.
async function metaFor(env, clientKey, range) {
  const mc = META_CLIENTS[clientKey];
  if (!mc || !env.META_ADS_TOKEN) return { error: "Ad figures aren't available right now." };
  try {
    const s = await fetchSummary(env, mc, range);
    const t = s.totals;
    const pickT = ({ spend, impressions, reach, linkClicks, landingPageViews, ctr, cpc, cpm, leads, costPerLead, conversions, costPerConversion }) =>
      ({ spend, impressions, reach, linkClicks, landingPageViews, ctr, cpc, cpm, leads, costPerLead, conversions, costPerConversion });
    return {
      fetched_at: s.fetchedAt,
      totals: { ...pickT(t), frequency: t.frequency },
      conversions: s.conversions.map((c) => ({ name: c.name, count: c.count, costEach: c.costEach })),
      daily: s.daily,
      campaigns: s.campaigns.filter((c) => c.spend > 0 || c.impressions > 0)
        .map((c) => ({ name: c.name, status: c.status === "ACTIVE" ? "live" : "off", ...pickT(c) })),
      ads: s.ads.map((a) => ({ name: a.name, campaign: a.campaign, ...pickT(a) })),
    };
  } catch (e) {
    console.error("client dash meta error", clientKey, e instanceof MetaError ? e.message : e);
    return { error: "Ad figures aren't available right now. Please try again shortly." };
  }
}

// Cariad's bookings and leads: the same client-safe figures as its own report (cariad-lead-booker,
// /report/api/data), signed in with that report's password over the CARIAD service binding.
async function cariadFor(env, range) {
  const base = cariadBase(env);
  if (!base || !env.CARIAD_REPORT_PASSWORD) return { error: "Bookings aren't available right now." };
  const local = /^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(base);
  const send = env.CARIAD && !local ? (u, init) => env.CARIAD.fetch(u, init) : fetch;
  try {
    const login = await send(`${base}/report/login`, {
      method: "POST", body: new URLSearchParams({ password: env.CARIAD_REPORT_PASSWORD }), redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" }, signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
    if (login.status !== 303 || !cookie) throw new Error(`login ${login.status}`);
    const q = new URLSearchParams({ from: range.since, to: range.until });
    const res = await send(`${base}/report/api/data?${q}`, { headers: { Cookie: cookie, Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`data ${res.status}`);
    const d = await res.json();
    return { summary: d.summary, leads: d.leads || [], websiteBookings: d.websiteBookings || [], bookings: d.bookings || null, trackingSince: d.trackingSince || null };
  } catch (e) {
    console.error("client dash cariad error", String((e && e.message) || e));
    return { error: "Bookings aren't available right now. Please try again shortly." };
  }
}

function cariadBase(env) {
  try {
    const u = new URL(env.CARIAD_DASHBOARD_URL || "");
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    if (u.protocol !== "https:" && !(local && u.protocol === "http:")) return null;
    return u.origin;
  } catch { return null; }
}

function noStore(res) {
  res.headers.set("cache-control", "no-store");
  return res;
}
