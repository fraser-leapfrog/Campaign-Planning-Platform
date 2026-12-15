// Billboard Reporting: client proof-of-play + footfall reports.
//
// Ported from the local Python tool (~/Downloads/leapfrog-campaign-reports). The Worker
// only stores settings and fetches raw numbers from the two APIs; all the maths and
// the report itself run in the browser (public/billboard/*).
//
//   Navori QL  (plays)    POST https://saas.navori.com/NavoriService/Api/<Method>, token header
//   Datajam    (footfall) GET  https://datajamportal.com/CustomerAPI/<Endpoint>/ with a JSON BODY
//
// Credentials are Worker secrets (Settings -> Variables and Secrets), never in the repo:
//   NAVORI_USERNAME, NAVORI_PASSWORD, DATAJAM_EMAIL, DATAJAM_PASSWORD
//
// Datajam gotcha: it only accepts GET *with a JSON body*. The Workers fetch() refuses to
// send a body on GET, so datajamGet() writes the HTTP request by hand over a TLS socket
// (cloudflare:sockets). datajamportal.com is not behind Cloudflare, so sockets can reach it.
//
// Verified API quirks (see the Python tool's README):
//   * Navori GetReportings: GroupByDate/GroupByGroup=true MERGE rows; use false/false for
//     one row per player/content/day. Duration/TotalDuration are milliseconds.
//   * Datajam GetData: max 30 days per call; row Date is "14-May" (no year); DwellTime adds a
//     duplicate "Aggr Data" row.

import { connect } from "cloudflare:sockets";
import { json, requireAccess } from "./utils.js";
import { OPEN_END } from "../public/billboard/model.js";

// --------------------------------------------------------------------------- schema
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS billboard_screens (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     name TEXT NOT NULL UNIQUE,
     location TEXT NOT NULL DEFAULT '',
     navori_player_id INTEGER,
     datajam_project TEXT,
     datajam_device TEXT,
     agreed_week_1_6 INTEGER,
     agreed_week_1_18 INTEGER,
     active INTEGER NOT NULL DEFAULT 1,
     notes TEXT NOT NULL DEFAULT ''
   )`,
  `CREATE TABLE IF NOT EXISTS billboard_campaigns (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     client_name TEXT NOT NULL,
     start_date TEXT NOT NULL,
     end_date TEXT NOT NULL,
     screen_ids TEXT NOT NULL DEFAULT '[]',
     artworks TEXT NOT NULL DEFAULT '[]',
     share_of_voice TEXT NOT NULL DEFAULT '1/6',
     include_footfall INTEGER NOT NULL DEFAULT 1,
     include_extra_pages INTEGER NOT NULL DEFAULT 1,
     show_agreed_line INTEGER NOT NULL DEFAULT 1,
     notes TEXT NOT NULL DEFAULT '',
     created_by TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS billboard_photos (
     campaign_id INTEGER PRIMARY KEY,
     data_url TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  // Campaign Board rows whose report to-do was deleted, so the board sync doesn't re-create it.
  `CREATE TABLE IF NOT EXISTS billboard_board_dismissed (
     board_id TEXT PRIMARY KEY,
     dismissed_at TEXT NOT NULL
   )`,
];

// First-run data, copied from the local tool (Nov 2026). Agreed plays are per SCREEN per week;
// a location's total is the sum of its screens (Parc Tawe 15,960 = 2 x 7,980; WMC 17,640 = 3 x 5,880).
const SEED_SCREENS = [
  ["Quadrant", "Quadrant Shopping Centre, Swansea", 123123, "Leapfrog", "JB005742", 5880, 1960],
  ["Parc Tawe Upper", "Parc Tawe Retail Park, Swansea", 123124, "Leapfrog", "JB005741", 7980, 2660],
  ["Parc Tawe Lower", "Parc Tawe Retail Park, Swansea", 123125, "Leapfrog", "JB005741", 7980, 2660],
  ["WMC - North", "Wales Millennium Centre", 127312, "Leapfrog", "JBNB000013", 5880, 1960],
  ["WMC - Middle", "Wales Millennium Centre", 127313, "Leapfrog", "JBNB000013", 5880, 1960],
  ["WMC - South", "Wales Millennium Centre", 127314, "Leapfrog", "JBNB000013", 5880, 1960],
  // Kingsway Centre, Newport (added 2026-11-26 on the live DB by hand; listed here for fresh installs).
  // 10s ads: 1/6 = 60 plays/hr, 1/18 = 20/hr; open Mon-Sat 9-6 + Sun 10-6 = 62 h/week. No JamBox yet.
  ["Kingsway WM North", "Kingsway Centre, Newport", 135011, null, null, 3720, 1240],
  ["Kingsway WM South", "Kingsway Centre, Newport", 135012, null, null, 3720, 1240],
  ["Kingsway Totem", "Kingsway Centre, Newport", 135013, null, null, 3720, 1240],
];
const SEED_CAMPAIGNS = [{
  client_name: "National Waterfront Museum", start_date: "2026-10-01", end_date: "2026-12-07",
  screens: ["Quadrant", "Parc Tawe Upper", "Parc Tawe Lower"],
  artworks: ["NWMS-Quadrant-Screen-Ads-Christmas", "NWMS-Quadrant-Screen-Ads-Christmas2",
    "NWMS-Quadrant-Screen-Ads-Christmas3", "NWMS-Quadrant-Screen-Ads-Christmas4", "NWMS-Quadrant-Screen-Ads-v2",
    "NWMS-Quadrant-Screen-Ads-v23", "NWMS-Quadrant-Screen-Ads-v24", "NWMS-Quadrant-Screen-Ads-v26",
    "NWMS-Quadrant-Screen-Ads2", "NWMS-Quadrant-Screen-Ads5", "NWMS-Quadrant-Screens-winter",
    "NWMS-Quadrant-Screens-winter2"],
  share_of_voice: "1/6",
}];

const ADDED_CAMPAIGN_COLUMNS = [
  ["show_agreed_line", "INTEGER NOT NULL DEFAULT 1"],   // agreed-per-day line on the plays chart
  ["show_agreed", "INTEGER NOT NULL DEFAULT 1"],        // any agreed-plays figure on the report/CSV (master switch)
  ["split_by_screen", "INTEGER NOT NULL DEFAULT 0"],    // extra pages: one daily page per screen, time of day per sensor
  ["artwork_keywords", "TEXT NOT NULL DEFAULT ''"],     // also count any artwork whose name contains one of these
  // Client share link (worker/share.js): random token in the URL + PBKDF2 password hash.
  ["share_token", "TEXT"],
  ["share_password", "TEXT"],
  ["share_password_plain", "TEXT"],                     // readable copy so the team can see it in The Pond (never sent to clients)
  ["share_enabled", "INTEGER NOT NULL DEFAULT 0"],
  ["share_updated_at", "TEXT"],
  ["report_status", "TEXT NOT NULL DEFAULT 'to_do'"],   // 'to_do' | 'completed'
  ["completed_at", "TEXT"],
  ["completed_by", "TEXT"],
  ["board_key", "TEXT"],                                // Campaign Board link (lowest board row id)
  ["board_ids", "TEXT NOT NULL DEFAULT '[]'"],          // all board rows (a 1/6 booking is 3 rows)
  ["demo_mode", "INTEGER NOT NULL DEFAULT 0"],          // showcase link: modelled plays, live footfall, no password (set in D1 by hand)
  ["social_client", "TEXT"],                            // Paid Socials client (worker/client-dash.js): a "Paid social" tab on the client link
  // Navori playlist (by name, e.g. "WMC's Playlist"): every ad in it counts, including ads added later.
  ["navori_playlist", "TEXT NOT NULL DEFAULT ''"],
  // Every ad name seen in that playlist so far, so an ad taken out of the playlist keeps its plays on the report.
  ["playlist_artworks", "TEXT NOT NULL DEFAULT '[]'"],
];

// Campaign Board bookings become report to-dos as soon as they're on the board (so the live client dashboard
// can be set up before launch), starting with those that end on or after this date (earlier ones were already
// reported by hand). Change it to widen the backlog.
const BOARD_SYNC_FROM = "2026-11-01";

// Board venue -> words that identify its screens (matched against screen location + name).
const VENUE_ALIASES = { wmc: ["wmc", "wales millennium centre"], "kingsway centre": ["kingsway"] };

let schemaReady = false;

// Safe to run from several requests at once (the tab's first load fires three in parallel):
// every statement is idempotent, so a race can't fail or seed twice.
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  // Columns added after the first release: add them to existing tables.
  const cols = (await env.DB.prepare("PRAGMA table_info(billboard_campaigns)").all()).results.map((r) => r.name);
  for (const [col, decl] of ADDED_CAMPAIGN_COLUMNS) {
    if (cols.includes(col)) continue;
    try {
      await env.DB.prepare(`ALTER TABLE billboard_campaigns ADD COLUMN ${col} ${decl}`).run();
    } catch (e) {
      if (!/duplicate column/i.test(String(e))) throw e;   // a parallel request added it first
    }
  }
  // Photo focal point (0-100 % across / down): the part of the photo every crop keeps in view.
  const photoCols = (await env.DB.prepare("PRAGMA table_info(billboard_photos)").all()).results.map((r) => r.name);
  for (const col of ["focus_x", "focus_y"]) {
    if (photoCols.includes(col)) continue;
    try {
      await env.DB.prepare(`ALTER TABLE billboard_photos ADD COLUMN ${col} REAL NOT NULL DEFAULT 50`).run();
    } catch (e) {
      if (!/duplicate column/i.test(String(e))) throw e;
    }
  }
  await env.DB.prepare(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_billboard_board_key ON billboard_campaigns(board_key)").run();
  const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM billboard_screens").first();
  if (n === 0) {
    // INSERT OR IGNORE: a parallel request that already seeded a name (UNIQUE) just skips it.
    await env.DB.batch(SEED_SCREENS.map((s) => env.DB.prepare(
      `INSERT OR IGNORE INTO billboard_screens (name, location, navori_player_id, datajam_project, datajam_device,
         agreed_week_1_6, agreed_week_1_18) VALUES (?,?,?,?,?,?,?)`).bind(...s)));
    const { results } = await env.DB.prepare("SELECT id, name FROM billboard_screens").all();
    const idByName = Object.fromEntries(results.map((r) => [r.name, r.id]));
    const now = new Date().toISOString();
    await env.DB.batch(SEED_CAMPAIGNS.map((c) => env.DB.prepare(
      `INSERT INTO billboard_campaigns (client_name, start_date, end_date, screen_ids, artworks, share_of_voice,
         created_by, created_at, updated_at)
       SELECT ?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM billboard_campaigns WHERE client_name = ?)`).bind(
      c.client_name, c.start_date, c.end_date, JSON.stringify(c.screens.map((s) => idByName[s]).filter(Boolean)),
      JSON.stringify(c.artworks), c.share_of_voice, "migrated", now, now, c.client_name)));
  }
  schemaReady = true;
}

// --------------------------------------------------------------------------- helpers
class ApiError extends Error {
  constructor(message, status = 502) { super(message); this.status = status; }
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const toDate = (s) => new Date(`${s}T00:00:00Z`);
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (s, n) => { const d = toDate(s); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const daysBetween = (a, b) => Math.round((toDate(b) - toDate(a)) / 86400000);

function todayLondon() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
}

function* dateChunks(start, end, maxDays) {
  let cur = start;
  while (cur <= end) {
    const chunkEnd = [addDays(cur, maxDays - 1), end].sort()[0];
    yield [cur, chunkEnd];
    cur = addDays(chunkEnd, 1);
  }
}

function needSecrets(env, names) {
  const missing = names.filter((n) => !env[n]);
  if (missing.length) {
    throw new ApiError(`Not set up yet: add ${missing.join(", ")} as secrets on the Worker ` +
      `(Cloudflare dashboard → Workers → campaign-planning-platform → Settings → Variables and Secrets).`, 503);
  }
}

// --------------------------------------------------------------------------- keep-alive HTTPS socket
// Navori ties a login token to the IP address that logged in. Worker fetch() requests can leave
// Cloudflare from different IPs, so a token from GetToken came back NOT_CONNECTED on the next call.
// Sending every Navori call down ONE keep-alive TLS connection keeps a single source IP.
class KeepAliveHttps {
  constructor(host) {
    this.host = host;
    this.socket = null;
    this.queue = Promise.resolve();   // one request at a time on the connection
  }

  open() {
    this.socket = connect({ hostname: this.host, port: 443 }, { secureTransport: "on" });
    this.writer = this.socket.writable.getWriter();
    this.reader = this.socket.readable.getReader();
    this.opened = true;
  }

  close() {
    if (!this.socket) return;
    try { this.writer.releaseLock(); } catch (_) { /* ignore */ }
    try { this.reader.releaseLock(); } catch (_) { /* ignore */ }
    try { this.socket.close(); } catch (_) { /* ignore */ }
    this.socket = null;
  }

  request(method, path, headers, body) {
    const run = () => this.send(method, path, headers, body);
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  async send(method, path, headers, body) {
    if (!this.socket) this.open();
    const enc = new TextEncoder();
    const bodyBytes = enc.encode(body || "");
    const head = enc.encode(`${method} ${path} HTTP/1.1\r\nHost: ${this.host}\r\nConnection: keep-alive\r\n` +
      `User-Agent: leapfrog-billboard-reporting\r\n` + Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("") +
      `Content-Length: ${bodyBytes.length}\r\n\r\n`);
    const req = new Uint8Array(head.length + bodyBytes.length);
    req.set(head); req.set(bodyBytes, head.length);
    try {
      await this.writer.write(req);
      const raw = await readHttpResponse(this.reader);
      if (headerEnd(raw) < 0) throw new Error("connection closed");
      const res = parseHttpResponse(raw);
      if ((res.headers.connection || "").toLowerCase() === "close") this.close();
      return res;
    } catch (e) {
      this.close();
      throw new ApiError(`Navori: connection problem (${e.message || e})`);
    }
  }
}

// --------------------------------------------------------------------------- Navori
class Navori {
  constructor(env) {
    needSecrets(env, ["NAVORI_USERNAME", "NAVORI_PASSWORD"]);
    this.env = env;
    const base = new URL(env.NAVORI_BASE_URL || "https://saas.navori.com/NavoriService/Api/");
    this.path = base.pathname.replace(/\/?$/, "/");
    this.http = new KeepAliveHttps(base.hostname);
    this.token = null;
  }

  // One shared login: Navori appears to allow one session per user, so parallel calls that each
  // logged in would cancel each other's tokens ("NOT_CONNECTED").
  login() {
    if (!this.loginPromise) {
      this.loginPromise = this.call("GetToken", { Login: this.env.NAVORI_USERNAME, Password: this.env.NAVORI_PASSWORD },
        false).then((data) => {
        if (!data.Token) throw new ApiError("Navori GetToken returned no token");
        this.token = data.Token;
      }).catch((e) => { this.loginPromise = null; throw e; });
    }
    return this.loginPromise;
  }

  async call(method, payload, needsToken = true, retry = true) {
    if (needsToken && !this.token) await this.login();
    const usedToken = this.token;
    const headers = { "Content-Type": "application/json; charset=utf-8" };
    if (needsToken) headers.Token = usedToken;
    let res;
    try {
      res = await this.http.request("POST", this.path + method, headers, JSON.stringify(payload || {}));
    } catch (e) {
      // Connection dropped (e.g. idle timeout): reconnect, which needs a fresh login on the new connection.
      if (needsToken && retry) {
        if (this.token === usedToken) { this.token = null; this.loginPromise = null; }
        return this.call(method, payload, needsToken, false);
      }
      throw e instanceof ApiError ? e : new ApiError(`Navori ${method}: network error`);
    }
    if (res.status !== 200) throw new ApiError(`Navori ${method}: HTTP ${res.status}`);
    let data;
    try { data = JSON.parse(new TextDecoder().decode(res.bodyBytes)); } catch (_) {
      throw new ApiError(`Navori ${method}: response was not JSON`);
    }
    const status = String(data.Status || "");
    if (status !== "SUCCESS") {
      // Session expired or replaced (e.g. someone logged in to QL elsewhere): log in again once.
      // Only the first call to notice resets the token; the others then share the new login.
      if (needsToken && retry && /AUTHORI|NOT_CONNECTED|TOKEN/i.test(status)) {
        if (this.token === usedToken) { this.token = null; this.loginPromise = null; }
        return this.call(method, payload, needsToken, false);
      }
      throw new ApiError(`Navori ${method}: ${status || "no status"}${method === "GetToken" ? " (check the Navori login)" : ""}`);
    }
    return data;
  }

  async players() {
    return (await this.call("GetPlayers", { Filter: "*" })).PlayerList || [];
  }

  // Playlists live in a group (WMC, Quadrant...). GetPlaylists with no GroupId returns nothing.
  async playlists() {
    const groups = (await this.call("GetGroups", { Filter: "*" })).GroupList || [];
    const out = [];
    for (const g of groups) {
      // Navori's shared parent groups (SAAS, Europe, United Kingdom) answer NOT_AUTHORIZED: skip them. No re-login
      // retry here (GetGroups just proved the login works), or each of those groups would cost a fresh login.
      let list;
      try {
        list = (await this.call("GetPlaylists", { GroupId: g.Id, Filter: "*" }, true, false)).PlaylistList || [];
      } catch (e) {
        if (/NOT_AUTHORI/i.test(e.message)) continue;
        throw e;
      }
      for (const p of list) {
        out.push({ id: p.Id, name: String(p.Name || "").trim(), group_id: g.Id, group: String(g.Name || "").trim() });
      }
    }
    return out;
  }

  // The ads in a playlist, in loop order. Contents only carry a media id; names come from the group's media library.
  async playlistItems(playlist) {
    const contents = (await this.call("GetPlaylistContents", { PlaylistId: playlist.id })).PlaylistContentList || [];
    const medias = (await this.call("GetMedias", { GroupId: playlist.group_id, Filter: "*" })).MediaList || [];
    const byId = new Map(medias.map((x) => [x.Id, x]));
    const items = new Map();   // name -> item (an ad can sit in the loop more than once)
    for (const c of [...contents].sort((a, b) => a.Index - b.Index)) {
      const media = byId.get(c.ContentId);
      if (!media || !media.Name) continue;   // templates etc. have no media row
      const it = items.get(media.Name) || { name: media.Name, type: media.Type || c.Type || "", seconds: Math.round(Number(media.Duration || 0) / 1000), slots: 0 };
      it.slots += 1;
      items.set(media.Name, it);
    }
    return [...items.values()];
  }

  // One row per player/content/day. Dates inclusive. See the quirks at the top of the file.
  async reportings(playerIds, start, end) {
    const data = await this.call("GetReportings", {
      PlayerIdList: playerIds.map(Number), StartDate: start, EndDate: end, GroupByGroup: false, GroupByDate: false,
    });
    return data.ReportingList || [];
  }
}

// --------------------------------------------------------------------------- Datajam
async function datajamGet(env, endpoint, body) {
  needSecrets(env, ["DATAJAM_EMAIL", "DATAJAM_PASSWORD"]);
  const base = new URL(env.DATAJAM_BASE_URL || "https://datajamportal.com/CustomerAPI/");
  const host = base.hostname;
  const path = base.pathname.replace(/\/?$/, "/") + endpoint + "/";   // trailing slash is required (else 301)
  const enc = new TextEncoder();
  const auth = btoa(String.fromCharCode(...enc.encode(`${env.DATAJAM_EMAIL}:${env.DATAJAM_PASSWORD}`)));
  const payload = body ? enc.encode(JSON.stringify(body)) : new Uint8Array();
  const head = `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nAuthorization: Basic ${auth}\r\n` +
    `Accept: application/json\r\nUser-Agent: leapfrog-billboard-reporting\r\nConnection: close\r\n` +
    (body ? `Content-Type: application/json\r\nContent-Length: ${payload.length}\r\n` : "") + "\r\n";

  const socket = connect({ hostname: host, port: 443 }, { secureTransport: "on", allowHalfOpen: false });
  const read = (async () => {
    const writer = socket.writable.getWriter();
    const headBytes = enc.encode(head);
    const req = new Uint8Array(headBytes.length + payload.length);
    req.set(headBytes); req.set(payload, headBytes.length);
    await writer.write(req);
    writer.releaseLock();
    // Datajam's server drops the TLS connection abruptly after replying; readHttpResponse copes.
    const reader = socket.readable.getReader();
    try {
      return await readHttpResponse(reader);
    } catch (e) {
      throw new ApiError(`Datajam ${endpoint}: ${e.message}`);
    }
  })();
  const timeout = new Promise((_, rej) => setTimeout(() => rej(new ApiError(`Datajam ${endpoint}: timed out`)), 60000));
  let raw;
  try {
    raw = await Promise.race([read, timeout]);
  } finally {
    try { await socket.close(); } catch (_) { /* already closed */ }
  }
  const { status, bodyBytes } = parseHttpResponse(raw);
  const text = new TextDecoder().decode(bodyBytes);

  if ([301, 302, 307, 308].includes(status)) throw new ApiError(`Datajam ${endpoint}: redirect (missing trailing slash?)`);
  if (status === 401) throw new ApiError("Datajam: authentication failed (check the Datajam login)");
  let data;
  try { data = JSON.parse(text); } catch (_) {
    throw new ApiError(`Datajam ${endpoint}: HTTP ${status}, not JSON`);
  }
  const msg = data && typeof data === "object" ? String(data.msg || data.message || "") : "";
  if (msg.includes("No Data Present")) return null;
  if (msg && !("device_info" in data || "projects" in data)) throw new ApiError(`Datajam ${endpoint}: ${msg}`);
  if (status !== 200) throw new ApiError(`Datajam ${endpoint}: HTTP ${status}`);
  return data;
}

function concatBytes(chunks, total) {
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

function headerEnd(raw) {
  for (let i = 0; i < raw.length - 3; i++) {
    if (raw[i] === 13 && raw[i + 1] === 10 && raw[i + 2] === 13 && raw[i + 3] === 10) return i;
  }
  return -1;
}

// Read one HTTP response from a socket reader and return its raw bytes. Only the header is
// parsed once; after that each new piece costs O(1) to check, so large replies stay cheap.
// If the server drops the connection after sending everything (Datajam does), that's fine.
async function readHttpResponse(reader) {
  const chunks = [];
  let total = 0, headEndAt = -1, info = null;
  const complete = () => {
    if (headEndAt < 0) {
      const prefix = concatBytes(chunks, total);
      headEndAt = headerEnd(prefix);
      if (headEndAt < 0) return false;
      const head = new TextDecoder().decode(prefix.subarray(0, headEndAt)).toLowerCase();
      const len = head.match(/\r\ncontent-length:\s*(\d+)/);
      info = { len: len ? Number(len[1]) : null, chunked: head.includes("transfer-encoding: chunked") };
    }
    const body = total - (headEndAt + 4);
    if (info.len !== null) return body >= info.len;
    if (info.chunked) return body >= 5 && endsWith(chunks, body >= 7 ? "\r\n0\r\n\r\n" : "0\r\n\r\n");
    return false;   // no length given: read until the server closes
  };
  for (;;) {
    let step;
    try {
      step = await reader.read();
    } catch (e) {
      if (headEndAt >= 0 && complete()) break;
      throw new Error("connection lost");
    }
    if (step.done) break;
    chunks.push(step.value);
    total += step.value.length;
    if (complete()) break;
  }
  return concatBytes(chunks, total);
}

function endsWith(chunks, str) {
  const want = new TextEncoder().encode(str);
  let i = want.length - 1;
  for (let c = chunks.length - 1; c >= 0 && i >= 0; c--) {
    const ch = chunks[c];
    for (let j = ch.length - 1; j >= 0 && i >= 0; j--, i--) if (ch[j] !== want[i]) return false;
  }
  return i < 0;
}

function parseHttpResponse(raw) {
  // Find the end of the headers (\r\n\r\n).
  let i = 0;
  while (i < raw.length - 3 && !(raw[i] === 13 && raw[i + 1] === 10 && raw[i + 2] === 13 && raw[i + 3] === 10)) i++;
  const headText = new TextDecoder().decode(raw.subarray(0, i));
  let bodyBytes = raw.subarray(i + 4);
  const [statusLine, ...lines] = headText.split("\r\n");
  const status = Number(statusLine.split(" ")[1]);
  const headers = {};
  for (const l of lines) {
    const k = l.indexOf(":");
    if (k > 0) headers[l.slice(0, k).trim().toLowerCase()] = l.slice(k + 1).trim();
  }
  if ((headers["transfer-encoding"] || "").toLowerCase().includes("chunked")) bodyBytes = dechunk(bodyBytes);
  else if (headers["content-length"]) bodyBytes = bodyBytes.subarray(0, Number(headers["content-length"]));
  return { status, headers, bodyBytes };
}

function dechunk(bytes) {
  const out = [];
  let pos = 0;
  const dec = new TextDecoder();
  while (pos < bytes.length) {
    let lineEnd = pos;
    while (lineEnd < bytes.length - 1 && !(bytes[lineEnd] === 13 && bytes[lineEnd + 1] === 10)) lineEnd++;
    const size = parseInt(dec.decode(bytes.subarray(pos, lineEnd)).split(";")[0], 16);
    if (!size) break;
    const start = lineEnd + 2;
    out.push(bytes.subarray(start, start + size));
    pos = start + size + 2;
  }
  const total = new Uint8Array(out.reduce((n, c) => n + c.length, 0));
  let off = 0;
  for (const c of out) { total.set(c, off); off += c.length; }
  return total;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// GetData rows say "14-May" with no year: map each day in the (<=30-day) chunk back to its full date.
function dayMonthLookup(start, end) {
  const out = {};
  for (let d = start; d <= end; d = addDays(d, 1)) {
    const dt = toDate(d);
    out[`${dt.getUTCDate()}-${MONTHS[dt.getUTCMonth()]}`] = d;
  }
  return out;
}

function dayMonthKey(text) {
  const [day, mon] = String(text || "").split("-");
  return `${parseInt(day, 10)}-${(mon || "").trim().slice(0, 3).toLowerCase()}`;
}

async function datajamDaily(env, project, device, start, end) {
  const rows = [];
  for (const [cs, ce] of dateChunks(start, end, 30)) {
    const data = await datajamGet(env, "GetData", {
      project_name: project, device_number: device, start_date: cs, end_date: ce, type_data: "Impression",
      filter: "Default",
    });
    if (!data) continue;
    const lookup = dayMonthLookup(cs, ce);
    for (const r of data.device_info || []) rows.push({ ...r, iso_date: lookup[dayMonthKey(r.Date)] || null });
  }
  return rows;
}

// --------------------------------------------------------------------------- demo plays
// Showcase campaigns (demo_mode = 1, e.g. Leapfrog's own house ad, set in D1 by hand) don't read plays from
// Navori: they're modelled from each screen's agreed weekly rate, spread over the centre's opening hours,
// running a little over agreed (+3.5% to +8.5% a day, about +6% on average). The daily wobble is fixed per
// screen and date, so the numbers don't change between refreshes. Today counts up to the current London time.
// Footfall stays live from Datajam.
const DEMO_HOURS = [[10.5, 16.5], [9, 17.5], [9, 17.5], [9, 17.5], [9, 17.5], [9, 17.5], [9, 17.5]];   // Sun..Sat
const DEMO_CLOSED = ["12-25"];                                                                       // MM-DD
const DEMO_AD_SECONDS = 10;
const DEMO_OVER = [1.035, 0.05];   // base, + up to this much

function demoNoise(text) {   // 0..1, stable for the same text
  let h = 2166136261;
  for (const ch of text) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  h ^= h >>> 13; h = Math.imul(h, 0x5bd1e995); h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

function londonHourNow() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit",
    minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map((p) => [p.type, p.value]));
  return Number(parts.hour) + Number(parts.minute) / 60;
}

function demoPlays(campaign, screens, through) {
  const key = campaign.share_of_voice === "1/18" ? "agreed_week_1_18" : "agreed_week_1_6";
  const weekHours = DEMO_HOURS.reduce((a, [o, c]) => a + (c - o), 0);
  const artworks = campaign.artworks.length ? campaign.artworks : [campaign.client_name];
  const today = todayLondon();
  const nowH = londonHourNow();
  const out = [];
  for (const s of screens) {
    if (!s[key]) continue;
    const perHour = s[key] / weekHours;
    for (let d = campaign.start_date; d <= through; d = addDays(d, 1)) {
      if (DEMO_CLOSED.includes(d.slice(5))) continue;
      const [open, close] = DEMO_HOURS[toDate(d).getUTCDay()];
      const hours = d === today ? Math.min(Math.max(nowH - open, 0), close - open) : close - open;
      if (hours <= 0) continue;
      const total = Math.round(perHour * hours * (DEMO_OVER[0] + DEMO_OVER[1] * demoNoise(`${campaign.id}|${s.id}|${d}`)));
      // Artworks take turns in the loop: share the plays evenly, the odd ones going to a different artwork each day.
      const base = Math.floor(total / artworks.length);
      const shift = daysBetween(campaign.start_date, d);
      artworks.forEach((artwork, i) => {
        const plays = base + (((i - shift) % artworks.length + artworks.length) % artworks.length < total % artworks.length ? 1 : 0);
        if (plays) out.push({ screen_id: s.id, date: d, artwork, plays, airtime_s: plays * DEMO_AD_SECONDS });
      });
    }
  }
  return out;
}

// --------------------------------------------------------------------------- data fetch
// opts.navori: a Navori client to share (several reports in one run use one login; see worker/daily-plays.js).
async function fetchCampaignData(env, campaign, screens, through, opts = {}) {
  if (campaign.demo_mode) {   // footfall as normal, modelled plays instead of Navori
    const data = await fetchCampaignData(env, { ...campaign, demo_mode: false, skip_plays: true }, screens, through);
    return { ...data, plays: demoPlays(campaign, screens, through) };
  }
  const warnings = [];
  const navori = campaign.skip_plays ? null : (opts.navori || new Navori(env));
  const wanted = new Set(campaign.skip_plays ? [] : campaign.artworks);
  // Keywords count any artwork whose name contains them (case-insensitive), so creatives uploaded
  // after the report was set up (e.g. before launch) are included automatically.
  const keywords = campaign.skip_plays ? [] : artworkKeywords(campaign);
  // Navori playlist: what's in it now, plus every ad seen in it before (kept on the campaign row).
  let playlist = null;
  const fromPlaylist = new Set(campaign.skip_plays ? [] : campaign.playlist_artworks || []);
  if (!campaign.skip_plays && campaign.navori_playlist) {
    try {
      playlist = await playlistNow(navori, campaign.navori_playlist);
      if (!playlist) {
        warnings.push(`Navori has no playlist called '${campaign.navori_playlist}', so only ads already seen in it are counted.`);
      } else {
        const before = fromPlaylist.size;
        for (const it of playlist.items) fromPlaylist.add(it.name);
        if (campaign.id && fromPlaylist.size > before) {
          // Not updated_at: that would make the client link refresh again straight away.
          await env.DB.prepare("UPDATE billboard_campaigns SET playlist_artworks=? WHERE id=?")
            .bind(JSON.stringify([...fromPlaylist].sort()), campaign.id).run();
        }
      }
    } catch (e) {
      warnings.push(`Couldn't read the playlist '${campaign.navori_playlist}' from Navori (${e.message}), so only ads already seen in it are counted.`);
    }
  }
  const counts = (name) => wanted.has(name) || fromPlaylist.has(name) || keywords.some((k) => String(name || "").toLowerCase().includes(k));
  const start = campaign.start_date;

  // ---- plays (Navori), per screen, in <=31-day chunks
  const totals = new Map();   // key screen|date|artwork -> [plays, airtime_s]
  await Promise.all((campaign.skip_plays ? [] : screens).map(async (s) => {
    if (!s.navori_player_id) {
      warnings.push(`${s.name}: no Navori player set, so no play data for this screen.`);
      return;
    }
    for (const [cs, ce] of dateChunks(start, through, 31)) {
      for (const r of await navori.reportings([s.navori_player_id], cs, ce)) {
        if (!counts(r.ContentName)) continue;
        const d = String(r.Date || "").slice(0, 10);
        if (!ISO.test(d)) { warnings.push(`${s.name}: a row for '${r.ContentName}' had no date.`); continue; }
        const key = `${s.id}|${d}|${r.ContentName}`;
        const t = totals.get(key) || [0, 0];
        t[0] += Number(r.ImpressionCount || 0);
        t[1] += Number(r.TotalDuration || 0) / 1000;   // ms -> s
        totals.set(key, t);
      }
    }
  }));
  const plays = [...totals.entries()].map(([key, [p, a]]) => {
    const [sid, date, artwork] = key.split("|");
    return { screen_id: Number(sid), date, artwork: key.slice(sid.length + date.length + 2), plays: p, airtime_s: a };
  });
  const played = new Set(plays.map((p) => p.artwork));
  for (const a of [...wanted].sort()) {
    if (!played.has(a)) warnings.push(`Artwork '${a}' has no plays on the campaign screens between ${start} and ${through}.`);
  }
  for (const k of keywords) {
    if (![...played].some((a) => a.toLowerCase().includes(k))) {
      warnings.push(`No artwork containing '${k}' played on the campaign screens between ${start} and ${through}.`);
    }
  }

  // ---- footfall (Datajam), each JamBox once
  const footfall = [];
  if (campaign.include_footfall) {
    for (const s of screens) if (!s.datajam_device) warnings.push(`${s.name}: no JamBox set, so no footfall for this screen.`);
    const devices = [...new Map(screens.filter((s) => s.datajam_device)
      .map((s) => [s.datajam_device, [s.datajam_project, s.datajam_device]])).values()];
    const expected = daysBetween(start, through) + 1;
    await Promise.all(devices.map(async ([project, device]) => {
      let rows;
      try {
        rows = await datajamDaily(env, project, device, start, through);
      } catch (e) {
        warnings.push(`JamBox ${device}: ${e.message}`);
        return;
      }
      const seen = new Set();
      const zero = [];
      for (const r of rows) {
        if (r.Device === "Aggr Data") continue;
        if (!r.iso_date) { warnings.push(`JamBox ${device}: skipped a row with unreadable date '${r.Date}'.`); continue; }
        if (seen.has(r.iso_date)) continue;
        seen.add(r.iso_date);
        const hours = Array.from({ length: 24 }, (_, h) => Number(r[`hour${String(h).padStart(2, "0")}`] || 0));
        if (hours.every((v) => v === 0)) zero.push(r.iso_date);
        footfall.push({ project, device, date: r.iso_date, hours });
      }
      if (seen.size < expected) warnings.push(`JamBox ${device}: footfall missing for ${expected - seen.size} of ${expected} days.`);
      if (zero.length) {
        warnings.push(`JamBox ${device}: recorded zero footfall on ${zero.length} day(s) (${zero.sort().slice(0, 6).join(", ")}` +
          `${zero.length > 6 ? ` and ${zero.length - 6} more` : ""}). The sensor may have been offline.`);
      }
    }));
  }

  if (campaign.share_of_voice) {
    const key = campaign.share_of_voice === "1/6" ? "agreed_week_1_6" : "agreed_week_1_18";
    const unrated = screens.filter((s) => !s[key]).map((s) => s.name);
    if (unrated.length) {
      warnings.push(`No agreed ${campaign.share_of_voice} rate set for ${unrated.join(", ")} (Screens tab), ` +
        "so they're left out of the agreed-vs-delivered comparison.");
    }
  }
  return {
    plays, footfall, warnings,
    // For the client page: the ads in the playlist now (null when the report doesn't follow a playlist).
    playlist: campaign.navori_playlist ? { name: playlist ? playlist.name : campaign.navori_playlist,
      items: playlist ? playlist.items : null, seen: [...fromPlaylist].sort() } : null,
  };
}

// Find a playlist by name (case, spaces and curly apostrophes ignored) and read what's in it. null if there isn't one.
const playlistKey = (name) => String(name || "").toLowerCase().replace(/[\u2018\u2019`]/g, "'").replace(/\s+/g, " ").trim();
async function playlistNow(navori, name) {
  const p = (await navori.playlists()).find((x) => playlistKey(x.name) === playlistKey(name));
  return p ? { ...p, items: await navori.playlistItems(p) } : null;
}

// "Cariad, mortgage" -> ["cariad", "mortgage"]. At least 3 characters each, so a stray letter can't match everything.
function artworkKeywords(c) {
  return [...new Set(String(c.artwork_keywords || "").split(",").map((k) => k.trim().toLowerCase()).filter((k) => k.length >= 3))];
}

// --------------------------------------------------------------------------- rows <-> JSON
function screenFromRow(r) {
  return { ...r, active: !!r.active };
}

function campaignFromRow(row) {
  const { share_password, share_password_plain, ...r } = row;   // client passwords only go out via the share panel (worker/share.js)
  return {
    ...r, share_enabled: !!r.share_enabled, artwork_keywords: r.artwork_keywords || "", screen_ids: JSON.parse(r.screen_ids || "[]"), artworks: JSON.parse(r.artworks || "[]"),
    navori_playlist: r.navori_playlist || "", playlist_artworks: JSON.parse(r.playlist_artworks || "[]"),
    include_footfall: !!r.include_footfall, include_extra_pages: !!r.include_extra_pages,
    show_agreed_line: r.show_agreed_line === undefined ? true : !!r.show_agreed_line,
    show_agreed: r.show_agreed === undefined ? true : !!r.show_agreed,
    split_by_screen: !!r.split_by_screen, demo_mode: !!r.demo_mode,
    report_status: r.report_status || "to_do", social_client: r.social_client || "", board_ids: JSON.parse(r.board_ids || "[]"), from_board: !!r.board_key,
  };
}

function validateCampaign(c, savedStart = null) {
  if (!String(c.client_name || "").trim()) throw new ApiError("Client name is required", 400);
  // Both dates are optional. No end keeps the report going (OPEN_END). No start: a saved report keeps the start it
  // has (clearing it must never throw away the history before today); a new one counts from today.
  if (!c.start_date) c.start_date = savedStart || todayLondon();
  if (!c.end_date) c.end_date = OPEN_END;
  if (!ISO.test(c.start_date) || !ISO.test(c.end_date)) throw new ApiError("Those dates aren't valid", 400);
  if (c.end_date < c.start_date) throw new ApiError("The end date is before the start date", 400);
  if (!Array.isArray(c.screen_ids) || !c.screen_ids.length) throw new ApiError("Pick at least one screen", 400);
  if (!Array.isArray(c.artworks)) throw new ApiError("Bad artworks list", 400);
  if (String(c.navori_playlist || "").length > 200) throw new ApiError("Playlist name is too long", 400);
  if (!c.artworks.length && !artworkKeywords(c).length && !String(c.navori_playlist || "").trim()) {
    throw new ApiError("Tick at least one artwork, add a name keyword (3+ letters) or pick a Navori playlist, so the report knows which ads to count", 400);
  }
  if (!["1/6", "1/18", ""].includes(c.share_of_voice)) throw new ApiError("Unknown package", 400);
  if (c.social_client && !/^[a-z0-9-]{1,40}$/.test(c.social_client)) throw new ApiError("Unknown paid social client", 400);
}

const SCREEN_FIELDS = ["name", "location", "navori_player_id", "datajam_project", "datajam_device",
  "agreed_week_1_6", "agreed_week_1_18", "active", "notes"];

function cleanScreen(b) {
  const s = {};
  for (const f of SCREEN_FIELDS) s[f] = b[f] === "" || b[f] === undefined ? null : b[f];
  s.name = String(s.name || "").trim();
  if (!s.name) throw new ApiError("Screen name is required", 400);
  s.location = String(s.location || "");
  s.notes = String(s.notes || "");
  s.active = s.active === null ? 1 : (s.active ? 1 : 0);
  for (const f of ["navori_player_id", "agreed_week_1_6", "agreed_week_1_18"]) {
    s[f] = s[f] === null ? null : Number(s[f]);
    if (s[f] !== null && !Number.isFinite(s[f])) throw new ApiError(`${f} must be a number`, 400);
  }
  if (!!s.datajam_project !== !!s.datajam_device) throw new ApiError("Set both the Datajam project and JamBox, or neither", 400);
  return s;
}

// --------------------------------------------------------------------------- Campaign Board link
// When a campaign on the Campaign Board finishes, it's marked Completed there and a report to-do is
// created here (client, dates, screens from its venues, package from its rotation; artworks are
// left for whoever writes the report). Runs whenever the Billboard campaign list is loaded.
const normName = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9]/g, "");

function levenshtein(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length];
}

// "Platform" vs "Platfform", "SIX - Hello Starling" vs "Six Hello Starling": treat as the same client.
function similarName(a, b) {
  const x = normName(a), y = normName(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (Math.min(x.length, y.length) >= 4 && (x.includes(y) || y.includes(x))) return true;
  return levenshtein(x, y) <= 2;
}

function screensForVenues(screens, venues) {
  const out = [];
  for (const v of venues) {
    const words = VENUE_ALIASES[String(v).toLowerCase()] || [String(v).toLowerCase()];
    for (const sc of screens) {
      if (!sc.active) continue;
      const hay = `${sc.location} ${sc.name}`.toLowerCase();
      if (words.some((w) => hay.includes(w)) && !out.includes(sc.id)) out.push(sc.id);
    }
  }
  return out.sort((a, b) => a - b);
}

async function syncFromBoard(env) {
  const today = todayLondon();
  // Same rule as the board's own reconcileStatuses: a campaign whose end date has passed is Completed.
  await env.DB.prepare(
    `UPDATE campaigns SET status = 'Completed', updated_at = datetime('now')
     WHERE end_date IS NOT NULL AND end_date < ?1 AND status != 'Completed'`).bind(today).run();

  // Every dated booking, from the moment it's created. Holds ("To Hold") wait until they're confirmed.
  const { results: rows } = await env.DB.prepare(
    `SELECT id, name, status, loc, rotation, start_date, end_date FROM campaigns
     WHERE deleted = 0 AND start_date IS NOT NULL AND end_date IS NOT NULL AND end_date >= ?1`)
    .bind(BOARD_SYNC_FROM).all();
  const alive = new Set(rows.map((r) => r.id));

  // A 1/6 booking is stored as three identical board rows (one per slot): one report per booking.
  const groups = new Map();
  for (const r of rows) {
    let loc = [];
    try { loc = JSON.parse(r.loc || "[]"); } catch (_) { /* bad JSON: no venues */ }
    loc = [...new Set(loc)].sort();
    const key = [normName(r.name), r.start_date, r.end_date, loc.join("|"), r.rotation || ""].join("#");
    if (!groups.has(key)) groups.set(key, { name: String(r.name).trim(), start: r.start_date, end: r.end_date, loc, rotation: r.rotation, ids: [], hold: true });
    const g = groups.get(key);
    g.ids.push(r.id);
    if (r.status !== "To Hold") g.hold = false;
  }

  const { results: existing } = await env.DB.prepare(
    `SELECT c.id, c.client_name, c.start_date, c.end_date, c.screen_ids, c.share_of_voice, c.board_key, c.board_ids,
       c.created_by, c.created_at, c.updated_at, c.share_enabled, (p.campaign_id IS NOT NULL) AS has_photo
     FROM billboard_campaigns c LEFT JOIN billboard_photos p ON p.campaign_id = c.id`).all();
  for (const c of existing) {
    c.ids = JSON.parse(c.board_ids || "[]");
    // Made by this sync and never saved in The Pond: it keeps following the board.
    c.untouched = c.created_by === "campaign-board" && c.updated_at === c.created_at;
  }
  const reportFor = (id) => existing.find((c) => c.ids.includes(id));
  const keys = new Set(existing.map((c) => c.board_key).filter(Boolean));
  const { results: dismissedRows } = await env.DB.prepare("SELECT board_id FROM billboard_board_dismissed").all();
  const dismissed = new Set(dismissedRows.map((r) => r.board_id));
  const { results: screens } = await env.DB.prepare("SELECT id, name, location, active FROM billboard_screens").all();
  const sovOf = (g) => (["1/6", "1/18"].includes(g.rotation) ? g.rotation : "");

  const now = new Date().toISOString();
  const stmts = [];
  const fresh = [];   // bookings with no report yet
  for (const g of groups.values()) {
    g.ids.sort();
    const key = g.ids[0];
    if (g.ids.some((id) => dismissed.has(id))) continue;
    const linked = g.ids.map(reportFor).find(Boolean);
    if (linked) {
      // Already has a report. Pick up slots added later, and copy board edits into reports nobody has saved yet.
      const ids = [...new Set([...linked.ids, ...g.ids])].sort();
      if (linked.untouched) {
        const scr = JSON.stringify(screensForVenues(screens, g.loc));
        if (linked.client_name !== g.name || linked.start_date !== g.start || linked.end_date !== g.end
          || linked.screen_ids !== scr || linked.share_of_voice !== sovOf(g) || ids.length !== linked.ids.length) {
          stmts.push(env.DB.prepare(
            `UPDATE billboard_campaigns SET client_name = ?, start_date = ?, end_date = ?, screen_ids = ?, share_of_voice = ?,
               board_ids = ?, notes = ? WHERE id = ? AND updated_at = created_at`).bind(
            g.name, g.start, g.end, scr, sovOf(g), JSON.stringify(ids),
            `Added from the Campaign Board (${g.loc.join(", ") || "no venues"}).`, linked.id));
        }
      } else if (ids.length !== linked.ids.length) {
        stmts.push(env.DB.prepare("UPDATE billboard_campaigns SET board_ids = ? WHERE id = ?").bind(JSON.stringify(ids), linked.id));
      }
      linked.ids = ids;
      continue;
    }
    if (g.hold || keys.has(key)) continue;
    fresh.push(g);
  }

  // A report someone already made by hand for the same client and much the same dates: link it, don't duplicate.
  // Best matches first (dates overlap / dates covered, 1 = identical), each report and booking used once, and
  // only when the dates mostly agree, so a "November" report isn't mistaken for a year-long booking.
  const span = (a, b) => daysBetween(a, b) + 1;
  const pairs = [];
  for (const g of fresh) {
    for (const c of existing) {
      if (c.board_key || c.end_date === OPEN_END || !similarName(c.client_name, g.name) || c.start_date > g.end || c.end_date < g.start) continue;
      const lo = c.start_date > g.start ? c.start_date : g.start, hi = c.end_date < g.end ? c.end_date : g.end;
      const all0 = c.start_date < g.start ? c.start_date : g.start, all1 = c.end_date > g.end ? c.end_date : g.end;
      pairs.push({ g, c, score: span(lo, hi) / span(all0, all1) });
    }
  }
  pairs.sort((a, b) => b.score - a.score);
  for (const { g, c, score } of pairs) {
    if (score < 0.5 || g.matched || c.board_key) continue;
    g.matched = true;
    c.board_key = g.ids[0];
    c.ids = g.ids;
    stmts.push(env.DB.prepare(
      "UPDATE billboard_campaigns SET board_key = ?, board_ids = ? WHERE id = ? AND board_key IS NULL")
      .bind(g.ids[0], JSON.stringify(g.ids), c.id));
  }

  for (const g of fresh) {
    if (g.matched) continue;
    const key = g.ids[0];
    stmts.push(env.DB.prepare(
      `INSERT OR IGNORE INTO billboard_campaigns (client_name, start_date, end_date, screen_ids, artworks, share_of_voice,
         include_footfall, include_extra_pages, show_agreed_line, notes, report_status, board_key, board_ids,
         created_by, created_at, updated_at)
       VALUES (?,?,?,?,'[]',?,1,1,1,?,'to_do',?,?,'campaign-board',?,?)`).bind(
      g.name, g.start, g.end, JSON.stringify(screensForVenues(screens, g.loc)), sovOf(g),
      `Added from the Campaign Board (${g.loc.join(", ") || "no venues"}).`,
      key, JSON.stringify(g.ids), now, now));
  }

  // Booking deleted from the board: drop its report too, but only if nobody has done anything with it
  // (never saved, no client link, no photo).
  for (const c of existing) {
    if (c.untouched && c.ids.length && !c.share_enabled && !c.has_photo && c.ids.every((id) => !alive.has(id))) {
      stmts.push(env.DB.prepare(
        "DELETE FROM billboard_campaigns WHERE id = ? AND updated_at = created_at AND share_enabled = 0").bind(c.id));
    }
  }
  if (stmts.length) await env.DB.batch(stmts);
}

// --------------------------------------------------------------------------- routes
export async function handleBillboard(request, env, pathname) {
  if (!pathname.startsWith("/api/billboard/")) return null;
  // Behind Cloudflare Access in production; DEV_LOCAL_EMAIL is only ever set by `wrangler dev --var`.
  const email = requireAccess(request) || env.DEV_LOCAL_EMAIL;
  if (!email) return json({ error: "unauthorized" }, 401);
  try {
    await ensureSchema(env);
    const res = await route(request, env, pathname.slice("/api/billboard".length), email);
    res.headers.set("Cache-Control", "no-store");   // always live numbers, never a cached copy
    return res;
  } catch (e) {
    if (e instanceof ApiError) return json({ error: e.message }, e.status);
    console.error("billboard error", e);
    // Internal tool behind Cloudflare Access, so showing the message helps diagnose problems.
    return json({ error: `Something went wrong on the server: ${String(e && e.message || e).slice(0, 300)}` }, 500);
  }
}

async function route(request, env, path, email) {
  const m = request.method;
  const url = new URL(request.url);
  const body = async () => { try { return await request.json(); } catch (_) { throw new ApiError("Bad JSON", 400); } };
  let match;

  if (path === "/status" && m === "GET") {
    return json({
      navori: !!(env.NAVORI_USERNAME && env.NAVORI_PASSWORD), datajam: !!(env.DATAJAM_EMAIL && env.DATAJAM_PASSWORD),
      today: todayLondon(),
      // Names only (never values) of any login-like settings the Worker can see, to help spot typos.
      settings_seen: Object.keys(env).filter((k) => /navori|datajam/i.test(k)).sort(),
    });
  }

  // ---- screens
  if (path === "/screens" && m === "GET") {
    const { results } = await env.DB.prepare("SELECT * FROM billboard_screens ORDER BY name").all();
    return json(results.map(screenFromRow));
  }
  if (path === "/screens" && m === "POST") {
    const s = cleanScreen(await body());
    try {
      const r = await env.DB.prepare(`INSERT INTO billboard_screens (${SCREEN_FIELDS.join(",")}) VALUES (${SCREEN_FIELDS.map(() => "?").join(",")}) RETURNING *`)
        .bind(...SCREEN_FIELDS.map((f) => s[f])).first();
      return json(screenFromRow(r), 201);
    } catch (e) {
      if (String(e).includes("UNIQUE")) throw new ApiError("A screen with that name already exists", 409);
      throw e;
    }
  }
  if ((match = path.match(/^\/screens\/(\d+)$/))) {
    const id = Number(match[1]);
    if (m === "PATCH") {
      const s = cleanScreen(await body());
      try {
        const r = await env.DB.prepare(`UPDATE billboard_screens SET ${SCREEN_FIELDS.map((f) => `${f}=?`).join(",")} WHERE id=? RETURNING *`)
          .bind(...SCREEN_FIELDS.map((f) => s[f]), id).first();
        if (!r) throw new ApiError("Screen not found", 404);
        return json(screenFromRow(r));
      } catch (e) {
        if (String(e).includes("UNIQUE")) throw new ApiError("A screen with that name already exists", 409);
        throw e;
      }
    }
    if (m === "DELETE") {
      const { results } = await env.DB.prepare("SELECT screen_ids FROM billboard_campaigns").all();
      if (results.some((r) => JSON.parse(r.screen_ids || "[]").includes(id))) {
        throw new ApiError("This screen is used by a saved campaign. Untick Active instead.", 409);
      }
      await env.DB.prepare("DELETE FROM billboard_screens WHERE id=?").bind(id).run();
      return json({ ok: true });
    }
  }

  // ---- Campaign Board -> report links, for the "Open report" button in the board's Edit campaign window
  if (path === "/board-links" && m === "GET") {
    // Sync first, so a booking saved a moment ago already has its report.
    try { await syncFromBoard(env); } catch (e) { console.error("billboard board sync failed", e); }
    const { results } = await env.DB.prepare(
      "SELECT id, board_ids, report_status, share_enabled, end_date FROM billboard_campaigns WHERE board_ids != '[]'").all();
    return json(results.map((r) => ({ id: r.id, board_ids: JSON.parse(r.board_ids || "[]"), report_status: r.report_status,
      share_enabled: !!r.share_enabled, end_date: r.end_date })));
  }

  // ---- campaigns
  if (path === "/campaigns" && m === "GET") {
    // A failed board sync shouldn't stop the list loading.
    try { await syncFromBoard(env); } catch (e) { console.error("billboard board sync failed", e); }
    const { results } = await env.DB.prepare(
      `SELECT c.*, (p.campaign_id IS NOT NULL) AS has_photo FROM billboard_campaigns c
       LEFT JOIN billboard_photos p ON p.campaign_id = c.id ORDER BY c.start_date DESC, c.id DESC`).all();
    return json(results.map((r) => ({ ...campaignFromRow(r), has_photo: !!r.has_photo })));
  }
  if (path === "/campaigns" && m === "POST") {
    const c = await body();
    validateCampaign(c);
    const now = new Date().toISOString();
    const r = await env.DB.prepare(
      `INSERT INTO billboard_campaigns (client_name, start_date, end_date, screen_ids, artworks, share_of_voice,
         include_footfall, include_extra_pages, show_agreed_line, show_agreed, split_by_screen, artwork_keywords, notes,
         social_client, navori_playlist, created_by, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`).bind(
      c.client_name.trim(), c.start_date, c.end_date, JSON.stringify(c.screen_ids.map(Number)),
      JSON.stringify([...new Set(c.artworks)]), c.share_of_voice, c.include_footfall ? 1 : 0,
      c.include_extra_pages ? 1 : 0, c.show_agreed_line === false ? 0 : 1, c.show_agreed === false ? 0 : 1,
      c.split_by_screen ? 1 : 0, String(c.artwork_keywords || "").trim(), String(c.notes || ""), c.social_client || null, String(c.navori_playlist || "").trim(), email, now, now).first();
    return json(campaignFromRow(r), 201);
  }
  if ((match = path.match(/^\/campaigns\/(\d+)$/))) {
    const id = Number(match[1]);
    if (m === "PATCH") {
      const c = await body();
      const saved = await env.DB.prepare("SELECT start_date FROM billboard_campaigns WHERE id=?").bind(id).first();
      validateCampaign(c, saved && saved.start_date);
      const r = await env.DB.prepare(
        `UPDATE billboard_campaigns SET client_name=?, start_date=?, end_date=?, screen_ids=?, artworks=?,
           share_of_voice=?, include_footfall=?, include_extra_pages=?, show_agreed_line=?, show_agreed=?, split_by_screen=?, artwork_keywords=?, notes=?, social_client=?,
           playlist_artworks = CASE WHEN navori_playlist = ? THEN playlist_artworks ELSE '[]' END, navori_playlist=?, updated_at=?
           WHERE id=? RETURNING *`).bind(
        c.client_name.trim(), c.start_date, c.end_date, JSON.stringify(c.screen_ids.map(Number)),
        JSON.stringify([...new Set(c.artworks)]), c.share_of_voice, c.include_footfall ? 1 : 0,
        c.include_extra_pages ? 1 : 0, c.show_agreed_line === false ? 0 : 1, c.show_agreed === false ? 0 : 1,
        c.split_by_screen ? 1 : 0, String(c.artwork_keywords || "").trim(), String(c.notes || ""), c.social_client || null,
        String(c.navori_playlist || "").trim(), String(c.navori_playlist || "").trim(), new Date().toISOString(), id).first();
      if (!r) throw new ApiError("Campaign not found", 404);
      return json(campaignFromRow(r));
    }
    if (m === "DELETE") {
      // If it came from the Campaign Board, remember that so the board sync doesn't bring it back.
      const row = await env.DB.prepare("SELECT board_ids FROM billboard_campaigns WHERE id=?").bind(id).first();
      const now = new Date().toISOString();
      await env.DB.batch([
        ...JSON.parse((row && row.board_ids) || "[]").map((bid) => env.DB.prepare(
          "INSERT OR IGNORE INTO billboard_board_dismissed (board_id, dismissed_at) VALUES (?, ?)").bind(bid, now)),
        env.DB.prepare("DELETE FROM billboard_campaigns WHERE id=?").bind(id),
        env.DB.prepare("DELETE FROM billboard_photos WHERE campaign_id=?").bind(id),
        // Client link numbers (worker/share.js). The table may not exist yet on a fresh database.
        env.DB.prepare("CREATE TABLE IF NOT EXISTS billboard_snapshots (campaign_id INTEGER PRIMARY KEY, data TEXT, fetched_at TEXT, attempted_at TEXT, error TEXT)"),
        env.DB.prepare("DELETE FROM billboard_snapshots WHERE campaign_id=?").bind(id),
      ]);
      return json({ ok: true });
    }
  }

  // ---- report to-do status
  if ((match = path.match(/^\/campaigns\/(\d+)\/report-status$/)) && m === "PUT") {
    const { report_status } = await body();
    if (!["to_do", "completed"].includes(report_status)) throw new ApiError("Unknown report status", 400);
    const done = report_status === "completed";
    const r = await env.DB.prepare(
      `UPDATE billboard_campaigns SET report_status = ?, completed_at = ?, completed_by = ? WHERE id = ? RETURNING *`)
      .bind(report_status, done ? new Date().toISOString() : null, done ? email : null, Number(match[1])).first();
    if (!r) throw new ApiError("Campaign not found", 404);
    return json(campaignFromRow(r));
  }

  // ---- campaign photo (optional, one per campaign; resized in the browser before upload)
  if ((match = path.match(/^\/campaigns\/(\d+)\/photo$/))) {
    const id = Number(match[1]);
    if (m === "GET") {
      const r = await env.DB.prepare("SELECT data_url, focus_x, focus_y FROM billboard_photos WHERE campaign_id=?").bind(id).first();
      return r ? json({ data_url: r.data_url, focus_x: r.focus_x, focus_y: r.focus_y }) : json({ error: "no photo" }, 404);
    }
    if (m === "PUT") {
      const { data_url } = await body();
      if (!/^data:image\/(jpeg|png);base64,/.test(data_url || "")) throw new ApiError("Not an image", 400);
      if (data_url.length > 1_800_000) throw new ApiError("Photo too large (keep it under about 1.3 MB)", 413);
      // A new photo starts with its focal point in the middle.
      await env.DB.prepare(`INSERT INTO billboard_photos (campaign_id, data_url, updated_at, focus_x, focus_y) VALUES (?,?,?,50,50)
        ON CONFLICT(campaign_id) DO UPDATE SET data_url=excluded.data_url, updated_at=excluded.updated_at, focus_x=50, focus_y=50`)
        .bind(id, data_url, new Date().toISOString()).run();
      return json({ ok: true });
    }
    if (m === "PATCH") {   // { focus_x, focus_y }: move the focal point only
      const b = await body();
      const pct = (v) => {
        const n = Number(v);
        if (!Number.isFinite(n)) throw new ApiError("Focal point must be a number", 400);
        return Math.round(Math.min(100, Math.max(0, n)) * 10) / 10;
      };
      const r = await env.DB.prepare("UPDATE billboard_photos SET focus_x=?, focus_y=?, updated_at=? WHERE campaign_id=?")
        .bind(pct(b.focus_x), pct(b.focus_y), new Date().toISOString(), id).run();
      if (!r.meta.changes) throw new ApiError("Add a photo first", 404);
      return json({ ok: true });
    }
    if (m === "DELETE") {
      await env.DB.prepare("DELETE FROM billboard_photos WHERE campaign_id=?").bind(id).run();
      return json({ ok: true });
    }
  }

  // ---- fetch a campaign's numbers (raw rows; the browser does the maths)
  if ((match = path.match(/^\/campaigns\/(\d+)\/data$/)) && m === "GET") {
    const row = await env.DB.prepare("SELECT * FROM billboard_campaigns WHERE id=?").bind(Number(match[1])).first();
    if (!row) throw new ApiError("Campaign not found", 404);
    const campaign = campaignFromRow(row);
    const yesterday = addDays(todayLondon(), -1);
    let through = url.searchParams.get("through");
    through = [ISO.test(through || "") ? through : yesterday, yesterday, campaign.end_date].sort()[0];
    if (through < campaign.start_date) throw new ApiError(`No complete days yet: the campaign starts ${campaign.start_date}.`, 400);
    const ids = campaign.screen_ids;
    const { results } = await env.DB.prepare(
      `SELECT * FROM billboard_screens WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all();
    const byId = Object.fromEntries(results.map((r) => [r.id, screenFromRow(r)]));
    const screens = ids.map((i) => byId[i]).filter(Boolean);
    const data = await fetchCampaignData(env, campaign, screens, through);
    return json({ campaign, screens, start: campaign.start_date, end: through, fetched_at: new Date().toISOString(), ...data });
  }

  // ---- dropdown sources for the Screens tab
  if (path === "/sources" && m === "GET") {
    const out = { players: [], devices: [], errors: [] };
    try {
      out.players = (await new Navori(env).players())
        .map((p) => ({ id: p.Id, name: p.Name, group: p.GroupName })).sort((a, b) => String(a.name).localeCompare(b.name));
    } catch (e) { out.errors.push(e.message); }
    try {
      const projects = (await datajamGet(env, "GetUserProjects")).projects || [];
      for (const p of projects) {
        const info = await datajamGet(env, "GetDeviceInfo", { project_name: p.project_name });
        for (const d of (info && info.device_info) || []) {
          out.devices.push({ project: p.project_name, device: d.device_number, location: d.dev_location_ref,
            status: d.registration_status, last_seen: d.last_seen });
        }
      }
    } catch (e) { out.errors.push(e.message); }
    return json(out);
  }

  // ---- Navori playlists for the report form; ?name= also returns what's in that one now
  if (path === "/playlists" && m === "GET") {
    const navori = new Navori(env);
    const name = url.searchParams.get("name");
    if (name) {
      const p = await playlistNow(navori, name);
      return json(p || { name, items: null });
    }
    return json((await navori.playlists()).sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name)));
  }

  // ---- artwork picker: what actually played on these players in this range
  if (path === "/artworks" && m === "GET") {
    const players = (url.searchParams.get("players") || "").split(",").map(Number).filter(Boolean);
    const start = url.searchParams.get("start");
    const end = url.searchParams.get("end");
    if (!players.length || !ISO.test(start || "") || !ISO.test(end || "") || end < start) return json([]);
    const navori = new Navori(env);
    const counts = new Map();
    for (const [cs, ce] of dateChunks(start, end, 31)) {
      for (const r of await navori.reportings(players, cs, ce)) {
        if (!r.ContentName) continue;
        counts.set(r.ContentName, (counts.get(r.ContentName) || 0) + Number(r.ImpressionCount || 0));
      }
    }
    return json([...counts.entries()].sort((a, b) => b[1] - a[1]).map(([artwork, plays]) => ({ artwork, plays })));
  }

  throw new ApiError("Not found", 404);
}

// Shared with worker/notifications.js (screen/JamBox/under-delivery checks and report to-dos).
export { ensureSchema, syncFromBoard, Navori, datajamGet, fetchCampaignData, todayLondon, addDays, daysBetween,
  campaignFromRow, screenFromRow, artworkKeywords };
