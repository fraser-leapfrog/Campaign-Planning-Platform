// Analytics → Cariad Mortgage Solutions: Facebook lead auto-booking for Cariad.
// The leads live in the cariad-lead-booker Worker (its own repo, on Cariad's own Cloudflare
// account), so there is no shared D1 or service binding: this file proxies that Worker's
// password-protected dashboard API, adding the password server-side so it never reaches the browser.
//
//   GET  /api/cariad/leads?from=&to=&form=&ad=     -> /dashboard/api/leads
//   GET  /api/cariad/report-access                -> { url, password } of Cariad's client report (CARIAD_REPORT_PASSWORD)
//   GET  /api/cariad/meta-conversions?from=&to=    -> /dashboard/api/meta-conversions (Meta's "Form Submissions - YCBM" count by ad)
//   GET  /api/cariad/leads/:id/events              -> /dashboard/api/leads/:id/events
//   POST /api/cariad/leads/:id/retry               -> /dashboard/api/leads/:id/retry
//   POST /api/cariad/leads/:id/mark-booked         -> /dashboard/api/leads/:id/mark-booked
//   POST /api/cariad/leads/:id/remove              -> /dashboard/api/leads/:id/remove
//   GET  /api/cariad/export.csv?from=&to=&form=&ad= -> /dashboard/export.csv
//   GET  /api/cariad/export-bookings.csv?from=&to=  -> /dashboard/export-bookings.csv (website bookings)
//
// Config (wrangler secret put ... --name campaign-planning-platform; type Secret so Git deploys keep it): CARIAD_DASHBOARD_URL (e.g. https://cariad-lead-booker.<sub>.workers.dev)
// and CARIAD_DASHBOARD_PASSWORD (the Cariad Worker's DASHBOARD_PASSWORD). Until both are set the
// tab shows a "not connected yet" message.

import { json, requireAccess } from "./utils.js";

const FILTERS = ["from", "to", "form", "ad"];
const TIMEOUT_MS = 15000;

export async function handleCariad(request, env, pathname) {
  if (!pathname.startsWith("/api/cariad")) return null;
  // Behind Cloudflare Access in production; DEV_LOCAL_EMAIL is only ever set by `wrangler dev --var`.
  if (!(requireAccess(request) || env.DEV_LOCAL_EMAIL)) return json({ error: "unauthorised" }, 401);

  const base = upstreamBase(env);
  if (!base || !env.CARIAD_DASHBOARD_PASSWORD) return noStore(json({ error: "not_connected" }, 503));

  const url = new URL(request.url);
  const filters = new URLSearchParams();
  for (const k of FILTERS) { const v = url.searchParams.get(k); if (v) filters.set(k, v.slice(0, 100)); }
  const qs = filters.toString() ? `?${filters}` : "";

  if (request.method === "GET" && pathname === "/api/cariad/leads") return forward(env, base, `/dashboard/api/leads${qs}`);
  // The client report's link and password, so the team can send it to Cariad (behind Access like everything here).
  if (request.method === "GET" && pathname === "/api/cariad/report-access") {
    return noStore(json({ url: `${base}/report`, password: env.CARIAD_REPORT_PASSWORD || null }));
  }
  if (request.method === "GET" && pathname === "/api/cariad/meta-conversions") return forward(env, base, `/dashboard/api/meta-conversions${qs}`);
  if (request.method === "GET" && pathname === "/api/cariad/export.csv") return forward(env, base, `/dashboard/export.csv${qs}`);
  if (request.method === "GET" && pathname === "/api/cariad/export-bookings.csv") return forward(env, base, `/dashboard/export-bookings.csv${qs}`);

  const m = pathname.match(/^\/api\/cariad\/leads\/(\d{1,12})\/(events|retry|mark-booked|remove)$/);
  if (m && m[2] === "events" && request.method === "GET") return forward(env, base, `/dashboard/api/leads/${m[1]}/events`);
  if (m && m[2] !== "events" && request.method === "POST") {
    // A custom header can't be sent cross-site without a CORS preflight (which we never allow),
    // so this stops another site making a signed-in teammate's browser press the buttons.
    if (request.headers.get("X-Requested-With") !== "pond") return json({ error: "refused" }, 403);
    const site = request.headers.get("Sec-Fetch-Site");
    if (site && site !== "same-origin") return json({ error: "refused" }, 403);
    return forward(env, base, `/dashboard/api/leads/${m[1]}/${m[2]}`, "POST");
  }
  return json({ error: "not found" }, 404);
}

// https only, except a localhost URL for `wrangler dev` against a local Cariad Worker.
function upstreamBase(env) {
  try {
    const u = new URL(env.CARIAD_DASHBOARD_URL || "");
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    if (u.protocol !== "https:" && !(local && u.protocol === "http:")) return null;
    return u.origin;
  } catch {
    return null;
  }
}

async function forward(env, base, path, method = "GET") {
  const headers = {
    Authorization: "Basic " + btoa(`pond:${env.CARIAD_DASHBOARD_PASSWORD}`),
    Accept: path.includes(".csv") ? "text/csv" : "application/json",
  };
  if (method === "POST") headers["X-Requested-With"] = "dashboard";
  let res;
  try {
    // Same-account workers.dev Workers can't fetch each other (404, error 1042): use the service
    // binding for the real Worker, plain fetch for a local `wrangler dev` URL.
    const local = /^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(base);
    const send = env.CARIAD && !local ? (u, init) => env.CARIAD.fetch(u, init) : fetch;
    res = await send(base + path, { method, headers, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    return noStore(json({ error: "unreachable", detail: e.name === "TimeoutError" ? "timed out" : "network error" }, 502));
  }
  // A wrong password or URL should read as a setup problem, not leak the upstream's login prompt.
  if (res.status === 401) return noStore(json({ error: "bad_password" }, 502));
  if (res.status >= 300 && res.status < 400) return noStore(json({ error: "unreachable", detail: "redirected" }, 502));

  const out = new Headers({ "cache-control": "no-store" });
  for (const h of ["content-type", "content-disposition"]) { const v = res.headers.get(h); if (v) out.set(h, v); }
  return new Response(res.body, { status: res.status, headers: out });
}

function noStore(res) {
  res.headers.set("cache-control", "no-store");
  return res;
}
