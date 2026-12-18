// Billboard Reporting tab: campaigns (form, artwork picker, photo, numbers, downloads) and the
// Screens settings (Navori player + JamBox mapping + agreed plays per week).
// Talks to /api/billboard/* (worker/billboard.js). Loaded as a module by index.html; the page
// tab handler calls window.Billboard.show() when the tab is opened.

import { buildModel, fmtInt, fmtHM, niceDate, versusText, reportBasename, summaryCsv, playsCsv, footfallCsv,
  download, OPEN_END } from "./model.js";

const API = "/api/billboard";
const LOOKBACK_DAYS = 14;   // the artwork picker also lists what played this long before the start
const PACKAGES = [["1/6", "1/6"], ["1/18", "1/18"]];

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const $ = (id) => document.getElementById(id);
const toDate = (s) => new Date(`${s}T00:00:00Z`);
const addDays = (s, n) => { const d = toDate(s); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const minDate = (...xs) => xs.filter(Boolean).sort()[0];

const state = {
  loaded: false, sub: "reports", status: null, screens: [], campaigns: [],
  selected: null,          // campaign id, or "new"
  form: null,              // the campaign being edited
  photo: null,             // data URL of the selected campaign's photo
  focus: [50, 50],         // its focal point, % across / down (kept in view by every crop)
  art: { key: null, list: [], loading: false, error: null }, filter: "",
  listQuery: "",           // the search box above the Reports list
  data: null,              // { id, updated_at, through, raw, model }
  sources: null, sourcesLoading: false,
  playlists: { list: null, loading: false, error: null },   // Navori playlists for the report form
  playlist: null,          // { name, loading, items, error }: what's in the form's playlist now
  share: null,             // { id, loading, busy, info, error, password (just set, shown once), editing }
};

async function api(path, opts = {}) {
  const res = await fetch(API + path, {
    method: opts.method || "GET", headers: opts.body ? { "content-type": "application/json" } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch (_) { /* not JSON */ }
  if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
  return data;
}

// ----------------------------------------------------------------------------- entry
let ready = null;
export function show() {
  if (!state.loaded) ready = init();
  return ready;
}

function showSub(sub) {
  const btn = document.querySelector(`#bb-subtabs [data-bb="${sub}"]`);
  if (btn && btn.getAttribute("aria-selected") !== "true") btn.click();
}

// Used by the notifications bell.
async function openReport(id) {
  window.LeapfrogBoard && window.LeapfrogBoard.showPage("billboard");
  await show();
  showSub("reports");
  if (!state.campaigns.some((c) => c.id === Number(id))) state.campaigns = await api("/campaigns");
  if (state.campaigns.some((c) => c.id === Number(id))) select(Number(id));
}
async function openScreens() {
  window.LeapfrogBoard && window.LeapfrogBoard.showPage("billboard");
  await show();
  showSub("screens");
}
window.Billboard = { show, openReport, openScreens };

async function init() {
  state.loaded = true;
  const view = $("view-billboard");
  view.addEventListener("click", onClick);
  view.addEventListener("input", onInput);
  view.addEventListener("change", onChange);
  $("bb-reports").innerHTML = `<div class="bb-empty">Loading…</div>`;
  try {
    [state.status, state.screens, state.campaigns] = await Promise.all([api("/status"), api("/screens"), api("/campaigns")]);
    // Paid Socials clients that can be added to a client link as a second tab (worker/client-dash.js).
    state.socialClients = await fetch("/api/client-dash/list").then((r) => (r.ok ? r.json() : [])).catch(() => []);
  } catch (e) {
    $("bb-reports").innerHTML = `<div class="bb-banner">Couldn't load Billboard Reporting: ${esc(e.message)}</div>`;
    return;
  }
  select(firstCampaignId());
}

// The first report still to do (oldest finished first), else the most recent campaign.
function firstCampaignId() {
  const { todo, live } = sortedCampaigns();
  const first = todo[0] || live[0] || state.campaigns[0];
  return first ? first.id : "new";
}

// Live: the client link is on and the campaign hasn't ended (incl. ones set up before launch).
// After the end date a report drops back into To do so the final report gets done.
const isLive = (c) => c.share_enabled && c.end_date >= today();

function sortedCampaigns() {
  const live = state.campaigns.filter(isLive)
    .sort((a, b) => a.end_date.localeCompare(b.end_date) || a.id - b.id);
  const rest = state.campaigns.filter((c) => !isLive(c));
  const todo = rest.filter((c) => c.report_status !== "completed")
    .sort((a, b) => a.end_date.localeCompare(b.end_date) || a.id - b.id);
  const done = rest.filter((c) => c.report_status === "completed")
    .sort((a, b) => String(b.completed_at || "").localeCompare(String(a.completed_at || "")) || b.id - a.id);
  return { live, todo, done };
}

// "Day 12 of 28" / "Starts 1 Dec" for the Live list.
function liveProgress(c) {
  const t = today();
  if (t < c.start_date) return `Starts ${niceDate(c.start_date)}`;
  const day = Math.round((toDate(t) - toDate(c.start_date)) / 86400000) + 1;
  if (c.end_date === OPEN_END) return `Day ${day}`;
  const total = Math.round((toDate(c.end_date) - toDate(c.start_date)) / 86400000) + 1;
  return `Day ${day} of ${total}`;
}

// ----------------------------------------------------------------------------- helpers
const today = () => (state.status && state.status.today) || new Date().toISOString().slice(0, 10);
const yesterday = () => addDays(today(), -1);
const screenById = () => Object.fromEntries(state.screens.map((s) => [s.id, s]));
const savedCampaign = () => state.campaigns.find((c) => c.id === state.form.id);

function blankForm() {
  return { id: null, client_name: "", start_date: today(), end_date: addDays(today(), 27), screen_ids: [], artworks: [],
    artwork_keywords: "", navori_playlist: "", share_of_voice: "1/6", include_footfall: true, include_extra_pages: true, split_by_screen: false, show_agreed: true, show_agreed_line: true, notes: "", social_client: "",
    has_photo: false };
}

const FIELDS = ["client_name", "start_date", "end_date", "screen_ids", "artworks", "artwork_keywords", "navori_playlist", "share_of_voice", "include_footfall", "social_client",
  "include_extra_pages", "split_by_screen", "show_agreed", "show_agreed_line", "notes"];
function isDirty() {
  const saved = savedCampaign();
  if (!saved) return true;
  const norm = (c) => JSON.stringify(FIELDS.map((f) => (Array.isArray(c[f]) ? [...c[f]].sort() : c[f])));
  return norm(saved) !== norm(state.form);
}

function setMsg(id, text, error = false) {
  const el = $(id);
  if (!el) return;
  el.textContent = text || "";
  el.classList.toggle("error", !!error);
}

// ----------------------------------------------------------------------------- reports view
function select(id) {
  state.selected = id;
  const c = state.campaigns.find((x) => x.id === id);
  state.form = c ? JSON.parse(JSON.stringify(c)) : blankForm();
  state.photo = null;
  state.focus = [50, 50];
  state.filter = "";
  state.data = null;
  state.share = c ? { id: c.id, loading: true } : null;
  renderReports();
  loadArtworks();
  loadPlaylist();
  if (c) state.share.ready = loadShare(c.id);
  if (c && c.has_photo) {
    api(`/campaigns/${c.id}/photo`).then((r) => {
      if (state.form.id !== c.id) return;
      state.photo = r.data_url;
      state.focus = [Number(r.focus_x ?? 50), Number(r.focus_y ?? 50)];
      renderPhoto();
    })
      .catch(() => {});
  }
}

function banner() {
  const s = state.status;
  if (!s || (s.navori && s.datajam)) return "";
  const missing = [!s.navori && "NAVORI_USERNAME, NAVORI_PASSWORD", !s.datajam && "DATAJAM_EMAIL, DATAJAM_PASSWORD"]
    .filter(Boolean).join(", ");
  return `<div class="bb-banner"><strong>Almost there:</strong> the Navori/Datajam logins aren't on the server yet, so numbers
    can't be fetched. Add these as <em>secrets</em> in Cloudflare → Workers → campaign-planning-platform → Settings →
    Variables and Secrets: <code>${esc(missing)}</code>.</div>`;
}

// Search the Reports list by client name, link address, screens/venues, playlist or package.
function matchesQuery(c, q) {
  if (!q) return true;
  const byId = Object.fromEntries(state.screens.map((s) => [s.id, s]));
  const screens = c.screen_ids.map((i) => byId[i]).filter(Boolean).flatMap((s) => [s.name, s.location]);
  const text = [c.client_name, c.share_token, c.navori_playlist, c.share_of_voice, ...screens].join(" ").toLowerCase();
  return q.split(/\s+/).every((w) => text.includes(w));
}

function listHtml() {
  const item = (c) => {
    const live = isLive(c);
    return `
    <button type="button" class="bb-item${c.report_status === "completed" && !live ? " done" : ""}" data-act="select" data-id="${c.id}" aria-current="${c.id === state.selected}">
      <div class="bb-item-name">${esc(c.client_name)}</div>
      <div class="bb-item-meta">${esc(niceDate(c.start_date))} – ${c.end_date === OPEN_END ? "ongoing" : esc(niceDate(c.end_date))}${c.share_of_voice ? ` · ${esc(c.share_of_voice)}` : ""}</div>
      <div class="bb-tags">${live ? `<span class="bb-tag live">${esc(liveProgress(c))}</span>` : ""}
        ${c.from_board ? `<span class="bb-tag">From Campaign Board</span>` : ""}
        ${c.report_status !== "completed" && !c.artworks.length && !c.artwork_keywords && !c.navori_playlist ? `<span class="bb-tag warn">Pick artworks</span>` : ""}
        ${c.navori_playlist ? `<span class="bb-tag">Playlist: ${esc(c.navori_playlist)}</span>` : ""}
        ${c.share_enabled && !live ? `<span class="bb-tag live">Client link on</span>` : ""}
        ${!live && c.report_status !== "completed" && c.end_date >= today() ? `<span class="bb-tag">Still running</span>` : ""}</div>
    </button>`;
  };
  const q = state.listQuery.trim().toLowerCase();
  const all = sortedCampaigns();
  const [live, todo, done] = [all.live, all.todo, all.done].map((g) => g.filter((c) => matchesQuery(c, q)));
  const none = q ? `<div class="bb-empty">No matches.</div>` : "";
  return `
    <div class="bb-group-head"><span class="bb-live-dot" aria-hidden="true"></span>Live <span class="bb-count">${live.length}</span></div>
    ${live.map(item).join("") || none || `<div class="bb-empty">No live reports. Turn on a report's client link and it shows here until the campaign ends.</div>`}
    <div class="bb-group-head">To do <span class="bb-count">${todo.length}</span></div>
    ${todo.map(item).join("") || none || `<div class="bb-empty">Nothing to do. New bookings on the Campaign Board appear here.</div>`}
    <div class="bb-group-head">Completed <span class="bb-count">${done.length}</span></div>
    ${done.map(item).join("") || none || `<div class="bb-empty">No completed reports yet.</div>`}`;
}

// Just the left-hand list (e.g. after a client link is turned on/off), leaving the editor alone.
function renderList() {
  const el = $("bb-list");
  if (el) el.innerHTML = listHtml();
}

function renderReports() {
  const list = listHtml();

  $("bb-reports").innerHTML = `${banner()}
    <div class="bb-layout">
      <div class="chart-card">
        <div class="chart-card-head"><h2>Reports</h2>
          <button type="button" class="btn btn-primary" data-act="new">New</button></div>
        <div class="search-wrap bb-list-search">
          <svg width="15" height="15" viewBox="0 0 15 15" fill="none" aria-hidden="true"><circle cx="6.5" cy="6.5" r="5" stroke="currentColor" stroke-width="1.4"/><path d="M10.2 10.2L13.5 13.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
          <input type="search" id="bb-list-search" placeholder="Search reports…" aria-label="Search reports" value="${esc(state.listQuery)}" autocomplete="off" />
        </div>
        <div class="bb-list" id="bb-list">${list}</div>
      </div>
      <div style="display:flex; flex-direction:column; gap:18px; min-width:0">
        <div class="chart-card" id="bb-editor">${editorHtml()}</div>
        <div class="chart-card" id="bb-share" ${state.form.id ? "" : "hidden"}></div>
        <div class="chart-card" id="bb-results" ${state.form.id ? "" : "hidden"}></div>
      </div>
    </div>`;
  renderArtworks();
  renderPhoto();
  renderShare();
  renderResults();
  updateSaveState();
}

function editorHtml() {
  const f = state.form;
  const screens = state.screens.filter((s) => s.active || f.screen_ids.includes(s.id));
  return `
    <div class="chart-card-head"><h2>${f.id ? "Campaign" : "New campaign"}</h2>${f.id ? statusHtml() : ""}</div>
    ${f.from_board ? `<p class="field-hint" style="margin:-4px 0 12px">Added from the Campaign Board. Check the screens and package, tick the artworks and save, then turn on the client link for the live dashboard.</p>` : ""}
    <form id="bb-form" onsubmit="return false" style="display:flex; flex-direction:column; gap:16px">
      <div class="field">
        <label class="field-label" for="bb-client">Client name <span class="required-mark">*</span></label>
        <input type="text" id="bb-client" data-f="client_name" value="${esc(f.client_name)}" placeholder="e.g. Swansea University" autocomplete="off" />
        <span class="field-hint">Shown on the report as “Client | Campaign Ads Report”.</span>
      </div>
      <div class="field">
        <span class="field-label">Campaign dates (optional)</span>
        <div class="date-range">
          <input type="date" data-f="start_date" value="${esc(f.start_date)}" aria-label="Start date" />
          <span class="arrow">→</span>
          <input type="date" data-f="end_date" value="${esc(f.end_date === OPEN_END ? "" : f.end_date)}" aria-label="End date (inclusive)" />
        </div>
        <span class="field-hint">Leave the end blank for an ongoing report: it keeps updating and the client page shows no dates. A blank start counts from today on a new report, and keeps the current start on a saved one.</span>
      </div>
      <div class="field">
        <span class="field-label">Screens <span class="required-mark">*</span></span>
        <div class="chip-group">${screens.map((s) => `<button type="button" class="chip" data-act="screen-chip" data-sid="${s.id}"
          aria-pressed="${f.screen_ids.includes(s.id)}">${esc(s.name)}${s.active ? "" : " (inactive)"}</button>`).join("")}</div>
      </div>
      <div class="field">
        <span class="field-label">Package (share of voice)</span>
        <div class="chip-group">${PACKAGES.map(([v, label]) => `<button type="button" class="chip" data-act="pkg" data-pkg="${v}"
          aria-pressed="${f.share_of_voice === v}">${esc(label)}</button>`).join("")}</div>
        <span class="field-hint">Agreed plays come from each screen's weekly rate (Screens tab), pro-rated to the days in the report.</span>
      </div>
      <div class="field">
        <span class="field-label">Report options</span>
        <label class="bb-check"><input type="checkbox" data-f="include_footfall" ${f.include_footfall ? "checked" : ""}/> Include footfall data (potential impressions)</label>
        <label class="bb-check"><input type="checkbox" data-f="include_extra_pages" ${f.include_extra_pages ? "checked" : ""}/> Include extra pages (daily performance, time of day)</label>
        <label class="bb-check bb-sub${f.include_extra_pages ? "" : " off"}" id="bb-split"><input type="checkbox" data-f="split_by_screen"
          ${f.split_by_screen ? "checked" : ""} ${f.include_extra_pages ? "" : "disabled"}/> Split those pages by screen (one daily page per screen; screens sharing a footfall sensor share a time-of-day page)</label>
        <label class="bb-check"><input type="checkbox" data-f="show_agreed" ${f.show_agreed !== false ? "checked" : ""}/> Show agreed plays (“% above agreed”, “Delivered Plays”, the agreed line and the CSV column)</label>
        <label class="bb-check bb-sub${f.show_agreed === false ? " off" : ""}" id="bb-agreed-line"><input type="checkbox" data-f="show_agreed_line"
          ${f.show_agreed_line !== false ? "checked" : ""} ${f.show_agreed === false ? "disabled" : ""}/> Show the agreed-plays line on the plays-per-day chart</label>
        <span class="field-hint">Agreed plays need the screens' weekly rates (Screens tab); the line also needs the extra pages. When agreed plays are off, the report says “Total Plays”.</span>
      </div>
      <div class="field">
        <span class="field-label" id="bb-art-label">Artworks</span>
        <div class="bb-art-tools">
          <input type="text" id="bb-art-filter" placeholder="Filter, e.g. skechers" value="${esc(state.filter)}" autocomplete="off" />
          <button type="button" class="btn btn-ghost" data-act="art-all">Select all shown</button>
          <button type="button" class="btn btn-ghost" data-act="art-none">Clear</button>
        </div>
        <div class="bb-art-list" id="bb-art-list"></div>
        <span class="field-hint" id="bb-art-hint"></span>
      </div>
      <div class="field">
        <label class="field-label" for="bb-keywords">Also count artwork whose name contains</label>
        <input type="text" id="bb-keywords" data-f="artwork_keywords" value="${esc(f.artwork_keywords || "")}" placeholder="e.g. Cariad" autocomplete="off" />
        <span class="field-hint">Comma-separated, 3+ letters each. Any artwork with one of these in its file name counts, including artwork uploaded later. Handy when you set the report up before launch.</span>
      </div>
      <div class="field">
        <label class="field-label" for="bb-playlist">Navori playlist (optional)</label>
        <select id="bb-playlist" data-f="navori_playlist">${playlistOptions(f.navori_playlist)}</select>
        <span class="field-hint" id="bb-playlist-hint">${playlistHint()}</span>
      </div>
      ${(state.socialClients || []).length ? `<div class="field">
        <label class="field-label" for="bb-social">Paid social (optional)</label>
        <select id="bb-social" data-f="social_client">
          <option value="">None</option>
          ${state.socialClients.map((x) => `<option value="${esc(x.client)}" ${f.social_client === x.client ? "selected" : ""}>${esc(x.name)}</option>`).join("")}
        </select>
        <span class="field-hint">Adds a “Paid social” tab to this report's client link, showing that client's Facebook and Instagram ad results. Same address and password.</span>
      </div>` : ""}
      <div class="field">
        <span class="field-label">Photo (optional)</span>
        <div id="bb-photo"></div>
      </div>
      <div class="field">
        <label class="field-label" for="bb-notes">Notes (internal, not on the report)</label>
        <textarea id="bb-notes" data-f="notes" rows="2">${esc(f.notes)}</textarea>
      </div>
      <div class="bb-actions">
        <button type="button" class="btn btn-primary" data-act="save" id="bb-save">${f.id ? "Save changes" : "Save campaign"}</button>
        ${f.id ? `<button type="button" class="btn btn-ghost btn-danger" data-act="delete">Delete</button>` : ""}
        <span class="bb-msg" id="bb-save-msg"></span>
      </div>
    </form>`;
}

function statusHtml() {
  const c = savedCampaign();
  if (!c) return "";
  return c.report_status === "completed"
    ? `<div class="bb-status"><span class="bb-pill done">Report completed${c.completed_at ? ` ${esc(niceDate(c.completed_at.slice(0, 10)))}` : ""}</span>
        <button type="button" class="btn btn-ghost" data-act="report-status" data-status="to_do">Move back to to-do</button></div>`
    : `<div class="bb-status"><span class="bb-pill">To do</span>
        <button type="button" class="btn btn-primary" data-act="report-status" data-status="completed">Mark report completed</button></div>`;
}

async function setReportStatus(status) {
  const c = savedCampaign();
  try {
    const r = await api(`/campaigns/${c.id}/report-status`, { method: "PUT", body: { report_status: status } });
    Object.assign(c, { report_status: r.report_status, completed_at: r.completed_at, completed_by: r.completed_by });
    Object.assign(state.form, { report_status: r.report_status, completed_at: r.completed_at });
    const keep = { photo: state.photo, data: state.data, art: state.art, filter: state.filter };
    renderReports();
    Object.assign(state, keep);
    renderArtworks(); renderPhoto(); renderResults(); updateSaveState();
  } catch (e) { setMsg("bb-save-msg", e.message, true); }
}

function updateSaveState() {
  const b = $("bb-save");
  if (b) b.disabled = !!state.form.id && !isDirty();
  const fetchBtn = $("bb-fetch");
  if (fetchBtn) fetchBtn.disabled = isDirty();
  const dirtyNote = $("bb-dirty-note");
  if (dirtyNote) dirtyNote.hidden = !isDirty();
}

// ---- artworks
function artworkKey() {
  const f = state.form;
  const byId = screenById();
  const players = [...new Set(f.screen_ids.map((i) => byId[i] && byId[i].navori_player_id).filter(Boolean))].sort();
  const start = addDays(f.start_date || today(), -LOOKBACK_DAYS);
  const end = minDate(f.end_date, today());
  return { players, start, end, key: `${players.join(",")}|${start}|${end}` };
}

let artTimer = null;
function loadArtworks() {
  clearTimeout(artTimer);
  artTimer = setTimeout(async () => {
    const { players, start, end, key } = artworkKey();
    if (key === state.art.key) return;
    state.art = { key, list: [], loading: !!players.length, error: null };
    renderArtworks();
    if (!players.length || !start || !end || end < start) return;
    try {
      const list = await api(`/artworks?players=${players.join(",")}&start=${start}&end=${end}`);
      if (state.art.key === key) state.art = { key, list, loading: false, error: null };
    } catch (e) {
      if (state.art.key === key) state.art = { key, list: [], loading: false, error: e.message };
    }
    renderArtworks();
  }, 350);
}

function visibleArtworks() {
  const counts = Object.fromEntries(state.art.list.map((a) => [a.artwork, a.plays]));
  const missing = state.form.artworks.filter((a) => !(a in counts)).map((a) => ({ artwork: a, plays: null }));
  const q = state.filter.trim().toLowerCase();
  return [...missing, ...state.art.list].filter((a) => !q || a.artwork.toLowerCase().includes(q));
}

function renderArtworks() {
  const el = $("bb-art-list");
  if (!el) return;
  const f = state.form;
  const { start, end, players } = artworkKey();
  const rows = visibleArtworks();
  const kw = keywordList();
  const byKeyword = (name) => kw.some((k) => name.toLowerCase().includes(k));
  const inPlaylist = playlistNames();
  el.innerHTML = rows.length ? rows.map((a) => `
    <label class="bb-art-row${a.plays === null ? " missing" : ""}">
      <input type="checkbox" data-art="${esc(a.artwork)}" ${f.artworks.includes(a.artwork) ? "checked" : ""}/>
      <span class="name">${esc(a.artwork)}${inPlaylist.has(a.artwork) ? ` <span class="bb-tag live">in playlist</span>` : byKeyword(a.artwork) ? ` <span class="bb-tag live">counted by keyword</span>` : ""}</span>
      <span class="plays">${a.plays === null ? "no plays found" : `${fmtInt(a.plays)} plays`}</span>
    </label>`).join("")
    : `<div class="bb-empty">${state.art.loading ? "Loading artwork names from Navori…"
      : state.art.error ? esc(state.art.error) : !players.length ? "Pick screens first to see which artworks played on them."
      : state.filter ? "Nothing matches that filter." : "No plays found on these screens in this period."}</div>`;
  $("bb-art-label").innerHTML = `Artworks <span class="required-mark">*</span> <span class="field-hint">(${f.artworks.length} selected${kw.length ? ", plus keyword matches" : ""}${f.navori_playlist ? ", plus the playlist's ads" : ""})</span>`;
  $("bb-art-hint").textContent = players.length
    ? `Artworks that played on the selected screens between ${niceDate(start)} and ${niceDate(end)}, most played first. Navori identifies artwork by file name, so tick every version used in this campaign.`
    : "";
}

// ---- Navori playlist (worker/billboard.js /playlists): every ad in it counts, including ads added later.
const plKey = (n) => String(n || "").toLowerCase().replace(/[\u2018\u2019`]/g, "'").replace(/\s+/g, " ").trim();

function playlistOptions(current) {
  const list = state.playlists.list || [];
  const known = list.some((p) => plKey(p.name) === plKey(current));
  return `<option value="">None</option>` +
    (current && !known ? `<option value="${esc(current)}" selected>${esc(current)}${state.playlists.loading ? "" : " (not found in Navori)"}</option>` : "") +
    list.map((p) => `<option value="${esc(p.name)}" ${plKey(p.name) === plKey(current) ? "selected" : ""}>${esc(p.name)} (${esc(p.group)})</option>`).join("");
}

function playlistHint() {
  const f = state.form;
  if (state.playlists.error) return `Couldn't load playlists from Navori: ${esc(state.playlists.error)}`;
  if (!f.navori_playlist) return "Pick one to count every ad in that playlist automatically, including ads added to it later. Ads already in it keep counting after they're taken out.";
  const pl = state.playlist;
  if (!pl || pl.loading) return "Reading the playlist from Navori…";
  if (pl.error) return `Couldn't read the playlist: ${esc(pl.error)}`;
  if (!pl.items) return "Navori has no playlist with this name.";
  return `${pl.items.length} ad${pl.items.length === 1 ? "" : "s"} in it now, all counted (tagged below when they've played). Ads added later are counted automatically.`;
}

async function loadPlaylists() {
  if (state.playlists.list || state.playlists.loading) return;
  state.playlists.loading = true;
  try { state.playlists.list = await api("/playlists"); } catch (e) { state.playlists.error = e.message; }
  state.playlists.loading = false;
  const sel = $("bb-playlist");
  if (sel && state.form) sel.innerHTML = playlistOptions(state.form.navori_playlist);
  if ($("bb-playlist-hint")) $("bb-playlist-hint").innerHTML = playlistHint();
}

async function loadPlaylist() {
  loadPlaylists();
  const name = state.form && state.form.navori_playlist;
  if (!name) { state.playlist = null; renderArtworks(); return; }
  if (state.playlist && state.playlist.name === name && !state.playlist.error) return;
  const pl = state.playlist = { name, loading: true };
  if ($("bb-playlist-hint")) $("bb-playlist-hint").innerHTML = playlistHint();
  try {
    const r = await api(`/playlists?name=${encodeURIComponent(name)}`);
    Object.assign(pl, { loading: false, items: r.items });
  } catch (e) { Object.assign(pl, { loading: false, error: e.message }); }
  if (state.playlist !== pl) return;
  if ($("bb-playlist-hint")) $("bb-playlist-hint").innerHTML = playlistHint();
  renderArtworks();
}

// Ads counted through the playlist: in it now, or seen in it before (saved on the report).
function playlistNames() {
  const f = state.form;
  if (!f || !f.navori_playlist) return new Set();
  const saved = savedCampaign();
  const seen = saved && plKey(saved.navori_playlist) === plKey(f.navori_playlist) ? saved.playlist_artworks || [] : [];
  const now = state.playlist && state.playlist.name === f.navori_playlist && state.playlist.items ? state.playlist.items.map((i) => i.name) : [];
  return new Set([...seen, ...now]);
}

// Same rule as the server (worker/billboard.js artworkKeywords).
function keywordList() {
  return [...new Set(String(state.form.artwork_keywords || "").split(",").map((k) => k.trim().toLowerCase()).filter((k) => k.length >= 3))];
}

// ---- client link (worker/share.js)
async function loadShare(id) {
  try {
    const info = await api(`/campaigns/${id}/share`);
    if (state.share && state.share.id === id) Object.assign(state.share, { loading: false, info, error: null });
  } catch (e) {
    if (state.share && state.share.id === id) Object.assign(state.share, { loading: false, error: e.message });
  }
  renderShare();
}

// Easy to read out or type: three groups of four, no look-alike characters (0/O, 1/l/I).
function makePassword() {
  const chars = "abcdefghjkmnpqrstuvwxyz23456789";
  const s = [...crypto.getRandomValues(new Uint32Array(12))].map((n) => chars[n % chars.length]).join("");
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}

const shareUrl = (info) => info.public_url;                  // https://leapfrogadvertising.com/reports/<slug>
const REPORTS_PREFIX = "leapfrogadvertising.com/reports/";
// Suggested address from the client name; the server adds 4 random characters if left as is.
const suggestSlug = (name) => String(name || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-")
  .replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");

function agoText(isoTime) {
  if (!isoTime) return "";
  const mins = Math.max(0, Math.round((Date.now() - Date.parse(isoTime)) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const h = Math.round(mins / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

function renderShare() {
  const el = $("bb-share");
  if (!el || !state.form.id) return;
  const sh = state.share || {};
  const c = savedCampaign();
  const head = (pill) => `<div class="chart-card-head"><h2>Client link</h2>${pill}</div>`;
  if (sh.loading) { el.innerHTML = `${head("")}<p class="field-hint">Loading…</p>`; return; }
  if (sh.error && !sh.info) { el.innerHTML = `${head("")}<p class="bb-msg error">${esc(sh.error)}</p>`; return; }
  const info = sh.info || {};
  const busy = sh.busy ? "disabled" : "";
  const msg = `<span class="bb-msg${sh.msgError ? " error" : ""}" id="bb-share-msg">${sh.msg ? esc(sh.msg) : ""}</span>`;
  const slugField = (label, creating = true) => `
    <div class="field" style="gap:4px"><label class="field-label" for="bb-share-slug">${label}</label>
      <div class="bb-share-row bb-slug"><span class="bb-slug-prefix">${REPORTS_PREFIX}</span>
        <input type="text" id="bb-share-slug" value="${esc(sh.slugDraft || "")}" placeholder="${esc(suggestSlug(c.client_name) || "client-name")}-xxxx"
          autocomplete="off" spellcheck="false" /></div>
      <span class="field-hint">Lowercase letters, numbers and hyphens.${creating ? " Leave blank for an automatic one (client name plus 4 random characters, harder to guess)." : ""}</span></div>`;
  const pwField = (label) => `
    <div class="field" style="gap:4px"><label class="field-label" for="bb-share-pw">${label}</label>
      <div class="bb-share-row"><input type="text" id="bb-share-pw" value="${esc(sh.draft || "")}" autocomplete="off" spellcheck="false" />
        <button type="button" class="btn btn-ghost" data-act="share-gen" ${busy}>Generate</button></div></div>`;

  if (!info.enabled) {
    if (sh.draft === undefined) sh.draft = info.has_password ? "" : makePassword();
    el.innerHTML = `${head(`<span class="bb-pill">Off</span>`)}
      <p class="field-hint" style="margin-top:0">A live results page for the client, locked with a password. It updates about
        every hour, includes today so far, and ${c.end_date === OPEN_END ? "keeps going until you turn the link off (no end date)"
        : `stops on the end date (${esc(niceDate(c.end_date))})`}. It never shows agreed
        plays, only “% above agreed”, and only when you're above it.</p>
      ${info.slug ? "" : slugField("Address")}
      ${info.password ? `<p class="field-hint" style="margin:0">Current password: <strong>${esc(info.password)}</strong></p>` : ""}
      ${pwField(info.has_password ? "New password (optional: leave blank to keep the current one)" : "Password for the client")}
      <div class="bb-actions"><button type="button" class="btn btn-primary" data-act="share-on" ${busy}>${info.path ? "Turn the link back on" : "Create client link"}</button>
        ${msg}</div>`;
    return;
  }

  const url = shareUrl(info);
  const status = info.status === "upcoming"
    ? `The campaign starts ${esc(niceDate(c.start_date))}. Until then the client sees a “starting soon” page; numbers appear from the first day.`
    : info.fetched_at
      ? `Numbers updated ${esc(agoText(info.fetched_at))}${info.status === "complete" ? ". The campaign has finished, so the page shows final results." : "; they update about every hour."}`
      : "No numbers fetched yet. Click Refresh numbers now.";
  el.innerHTML = `${head(`<span class="bb-pill done">On</span>`)}
    <div class="field" style="gap:4px"><span class="field-label">Link</span>
      <div class="bb-share-row"><input type="text" readonly value="${esc(url)}" aria-label="Client link" />
        <button type="button" class="btn btn-ghost" data-act="share-copy">Copy link</button>
        <a class="btn btn-ghost" href="${esc(url)}" target="_blank" rel="noopener">Open</a></div></div>
    ${sh.editingSlug ? `${slugField("New address", false)}
      <div class="bb-actions"><button type="button" class="btn btn-primary" data-act="share-slug-save" ${busy}>Save address</button>
        <button type="button" class="btn btn-ghost" data-act="share-slug-cancel" ${busy}>Cancel</button>${msg}</div>
      <p class="field-hint">The old address stops working straight away, so send the client the new one.</p>` : ""}
    ${sh.password || info.password ? `<div class="bb-share-new">Password: <strong>${esc(sh.password || info.password)}</strong>
        <button type="button" class="btn btn-ghost" data-act="share-copy-pw">Copy password</button>
        <button type="button" class="btn btn-ghost" data-act="share-copy-both">Copy link and password</button></div>`
      : info.has_password ? `<p class="field-hint">This password was set before The Pond kept a readable copy, so it can't be shown.
        Use Change password to set one you can see here (the client will need the new one).</p>` : ""}
    <p class="field-hint">${status}</p>
    ${info.error ? `<p class="bb-msg error">The last update failed (${esc(agoText(info.attempted_at))}): ${esc(info.error)}. The client still sees the previous numbers.</p>` : ""}
    ${sh.editingSlug ? "" : sh.editing ? `${pwField("New password")}
      <div class="bb-actions"><button type="button" class="btn btn-primary" data-act="share-pw-save" ${busy}>Save new password</button>
        <button type="button" class="btn btn-ghost" data-act="share-pw-cancel" ${busy}>Cancel</button>${msg}</div>
      <p class="field-hint">The client will need the new password. Anyone signed in with the old one is signed out.</p>`
      : `<div class="bb-actions">
        ${info.status !== "upcoming" ? `<button type="button" class="btn btn-primary" data-act="share-refresh" ${busy}>Refresh numbers now</button>` : ""}
        <button type="button" class="btn btn-ghost" data-act="share-pw" ${busy}>Change password</button>
        <button type="button" class="btn btn-ghost" data-act="share-slug" ${busy}>Change address</button>
        <button type="button" class="btn btn-ghost btn-danger" data-act="share-off" ${busy}>Turn off link</button>${msg}</div>`}`;
}

// Runs a share change with the buttons disabled and a progress/error message.
async function shareAction(fn, progress) {
  const sh = state.share;
  Object.assign(sh, { busy: true, msg: progress || "", msgError: false });
  renderShare();
  try { await fn(); sh.msg = sh.doneMsg || ""; } catch (e) { sh.msg = e.message; sh.msgError = true; }
  sh.busy = false; sh.doneMsg = "";
  renderShare();
}

async function shareSave(body) {
  const sh = state.share;
  sh.info = await api(`/campaigns/${sh.id}/share`, { method: "PUT", body });
  const c = state.campaigns.find((x) => x.id === sh.id);
  if (c) { c.share_enabled = sh.info.enabled; renderList(); }   // moves in/out of the Live list
}

async function shareRefresh() {
  const sh = state.share;
  sh.info = await api(`/campaigns/${sh.id}/share/refresh`, { method: "POST" });
  if (sh.info.error) throw new Error(`Couldn't fetch the numbers: ${sh.info.error}`);
}

function copyText(text, okMsg) {
  const sh = state.share;
  navigator.clipboard.writeText(text).then(
    () => { Object.assign(sh, { msg: okMsg, msgError: false }); renderShare(); },
    () => { Object.assign(sh, { msg: "Couldn't copy. Select the text and copy it instead.", msgError: true }); renderShare(); });
}

function onShareClick(act) {
  const sh = state.share;
  if (!sh || sh.busy) return;
  const pw = () => ($("bb-share-pw") ? $("bb-share-pw").value.trim() : "");
  const slug = () => ($("bb-share-slug") ? $("bb-share-slug").value.trim().toLowerCase() : "");
  switch (act) {
    case "share-gen": sh.draft = makePassword(); $("bb-share-pw").value = sh.draft; break;
    case "share-slug": sh.editingSlug = true; sh.editing = false; sh.slugDraft = sh.info.slug; sh.msg = ""; renderShare(); break;
    case "share-slug-cancel": sh.editingSlug = false; sh.msg = ""; renderShare(); break;
    case "share-slug-save": {
      const s = slug();
      if (!s) return;
      shareAction(async () => { await shareSave({ enabled: true, slug: s }); sh.editingSlug = false; sh.doneMsg = "Address changed."; }, "Saving…");
      break;
    }
    case "share-on": {
      const password = pw();
      const s = slug();
      shareAction(async () => {
        await shareSave({ enabled: true, ...(password ? { password } : {}), ...(s ? { slug: s } : {}) });
        if (password) sh.password = password;
        sh.draft = undefined;
        if (sh.info.status !== "upcoming") {
          sh.msg = "Link is on. Fetching the numbers for the client page (up to a minute)…";
          renderShare();
          await shareRefresh();
        }
      }, "Turning the link on…");
      break;
    }
    case "share-off":
      if (!confirm("Turn off the client link? The client can't open it until you turn it back on (same link and password).")) return;
      sh.password = null;
      shareAction(() => shareSave({ enabled: false }), "Turning off…");
      break;
    case "share-refresh":
      sh.doneMsg = "Numbers updated.";
      shareAction(shareRefresh, "Fetching fresh numbers (up to a minute)…");
      break;
    case "share-pw": sh.editing = true; sh.draft = makePassword(); sh.msg = ""; renderShare(); break;
    case "share-pw-cancel": sh.editing = false; sh.msg = ""; renderShare(); break;
    case "share-pw-save": {
      const password = pw();
      shareAction(async () => {
        await shareSave({ enabled: true, password });
        sh.password = password; sh.editing = false;
      }, "Saving…");
      break;
    }
    case "share-copy": copyText(shareUrl(sh.info), "Link copied."); break;
    case "share-copy-pw": copyText(sh.password || sh.info.password, "Password copied."); break;
    case "share-copy-both":
      copyText(`Your live campaign results: ${shareUrl(sh.info)}\nPassword: ${sh.password || sh.info.password}`, "Link and password copied.");
      break;
    default: break;
  }
}

// ---- photo
function renderPhoto() {
  const el = $("bb-photo");
  if (!el) return;
  const f = state.form;
  if (!f.id) { el.innerHTML = `<span class="field-hint">Save the campaign first, then add a photo for the report's front page.</span>`; return; }
  const [fx, fy] = state.focus;
  const pos = `object-position:${fx}% ${fy}%`;
  el.innerHTML = `<div class="bb-photo">
      ${state.photo ? `<div class="bb-focus-wrap">
        <div class="bb-focus" id="bb-focus" role="slider" tabindex="0" aria-label="Photo focal point"
          aria-valuetext="${Math.round(fx)}% across, ${Math.round(fy)}% down">
          <img src="${state.photo}" alt="Campaign photo" draggable="false" />
          <span class="bb-focus-dot" style="left:${fx}%; top:${fy}%"></span>
        </div>
        <span class="field-hint">Focal point: click or drag on the photo to choose the part that must stay in view
          (arrow keys nudge it). The crops update as you go.</span>
        <div class="bb-focus-previews">
          <figure><div class="bb-crop" style="aspect-ratio:16/7"><img src="${state.photo}" alt="" style="${pos}" /></div>
            <figcaption>Client page</figcaption></figure>
          <figure><div class="bb-crop" style="aspect-ratio:16/9"><img src="${state.photo}" alt="" style="${pos}" /></div>
            <figcaption>Client page on a phone</figcaption></figure>
          <figure><div class="bb-crop" style="aspect-ratio:422/370"><img src="${state.photo}" alt="" style="${pos}" /></div>
            <figcaption>PDF front page</figcaption></figure>
        </div></div>` : ""}
      <div style="display:flex; flex-direction:column; gap:8px">
        <label class="btn btn-ghost" style="cursor:pointer; align-self:flex-start">${state.photo || f.has_photo ? "Replace photo" : "Add a photo"}
          <input type="file" accept="image/jpeg,image/png" id="bb-photo-file" hidden /></label>
        ${state.photo || f.has_photo ? `<button type="button" class="btn btn-ghost btn-danger" data-act="photo-remove" style="align-self:flex-start">Remove photo</button>` : ""}
        <span class="field-hint">A photo of the screen showing the advert, for the front page. Without one, the front page uses a layout with no photo.</span>
        <span class="bb-msg" id="bb-photo-msg"></span>
      </div></div>`;
  wireFocus();
}

// Click/drag (or arrow keys) on the photo to move the focal point; saved when you let go.
let focusSaveTimer = null;
function wireFocus() {
  const box = $("bb-focus");
  if (!box) return;
  const apply = () => {
    const [x, y] = state.focus;
    box.querySelector(".bb-focus-dot").style.left = `${x}%`;
    box.querySelector(".bb-focus-dot").style.top = `${y}%`;
    box.setAttribute("aria-valuetext", `${Math.round(x)}% across, ${Math.round(y)}% down`);
    for (const img of $("bb-photo").querySelectorAll(".bb-crop img")) img.style.objectPosition = `${x}% ${y}%`;
  };
  const save = () => {
    clearTimeout(focusSaveTimer);
    focusSaveTimer = setTimeout(async () => {
      const id = state.form.id;
      try {
        await api(`/campaigns/${id}/photo`, { method: "PATCH", body: { focus_x: state.focus[0], focus_y: state.focus[1] } });
        if (state.form.id === id) setMsg("bb-photo-msg", "Focal point saved.");
      } catch (e) { setMsg("bb-photo-msg", e.message, true); }
    }, 250);
  };
  const fromEvent = (e) => {
    const r = box.getBoundingClientRect();
    const pct = (v) => Math.round(Math.min(100, Math.max(0, v)) * 10) / 10;
    state.focus = [pct(((e.clientX - r.left) / r.width) * 100), pct(((e.clientY - r.top) / r.height) * 100)];
    apply();
  };
  box.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    box.setPointerCapture(e.pointerId);
    box.focus();
    fromEvent(e);
    const move = (ev) => fromEvent(ev);
    const up = () => { box.removeEventListener("pointermove", move); box.removeEventListener("pointerup", up); save(); };
    box.addEventListener("pointermove", move);
    box.addEventListener("pointerup", up);
  });
  box.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 10 : 2;
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (!d) return;
    e.preventDefault();
    state.focus = state.focus.map((v, i) => Math.min(100, Math.max(0, v + d[i])));
    apply();
    save();
  });
}

function resizeImage(file, maxSide = 1600) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
      const canvas = Object.assign(document.createElement("canvas"),
        { width: Math.round(img.width * scale), height: Math.round(img.height * scale) });
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(img.src);
      resolve(canvas.toDataURL("image/jpeg", 0.85));
    };
    img.onerror = () => reject(new Error("That file isn't an image the browser can read."));
    img.src = URL.createObjectURL(file);
  });
}

async function uploadPhoto(file) {
  const f = state.form;
  setMsg("bb-photo-msg", "Uploading…");
  try {
    const dataUrl = await resizeImage(file);
    await api(`/campaigns/${f.id}/photo`, { method: "PUT", body: { data_url: dataUrl } });
    state.photo = dataUrl;
    state.focus = [50, 50];   // a new photo starts centred
    f.has_photo = true;
    const c = savedCampaign(); if (c) c.has_photo = true;
    renderPhoto();
  } catch (e) { setMsg("bb-photo-msg", e.message, true); }
}

// ---- results
function renderResults() {
  const el = $("bb-results");
  if (!el || !state.form.id) return;
  const c = savedCampaign();
  const last = minDate(c.end_date, yesterday());
  if (last < c.start_date) {
    el.innerHTML = `<div class="chart-card-head"><h2>Campaign numbers</h2></div>
      <p class="field-hint">No complete days of data yet. The campaign starts ${esc(niceDate(c.start_date))}.</p>`;
    return;
  }
  const d = state.data && state.data.id === c.id && state.data.updated_at === c.updated_at ? state.data : null;
  el.innerHTML = `
    <div class="chart-card-head"><h2>Campaign numbers</h2></div>
    <div class="bb-actions" style="margin-top:0">
      <div class="field" style="gap:4px"><label class="field-label" for="bb-through">Include data up to</label>
        <input type="date" id="bb-through" value="${esc(d ? d.through : last)}" min="${esc(c.start_date)}" max="${esc(last)}" /></div>
      <button type="button" class="btn btn-primary" data-act="fetch" id="bb-fetch" style="align-self:flex-end">Fetch numbers</button>
      <span class="bb-msg" id="bb-fetch-msg" style="align-self:flex-end"></span>
    </div>
    <p class="field-hint" id="bb-dirty-note" hidden>You have unsaved changes. Save the campaign before fetching its numbers.</p>
    <p class="field-hint">Pick an earlier date for an interim report. Today is never included because its data is incomplete.</p>
    <div id="bb-numbers">${d ? numbersHtml(d) : ""}</div>`;
}

function numbersHtml(d) {
  const m = d.model;
  const t = m.totals();
  const avd = m.agreedVsDelivered();
  const head = m.headlineRatio();   // "% above agreed", leaving out a part-day launch (as on the PDF)
  const kind = m.isComplete ? "Final" : "Interim";
  const stats = [];
  const hidden = avd && m.campaign.show_agreed === false ? " · not on the report" : "";
  if (avd) stats.push(`<div class="bb-stat"><div class="v">${fmtInt(avd.agreed)}</div><div class="l">Agreed plays</div>
      <div class="field-hint">${esc(avd.package)} · ${fmtInt(avd.weekly)} per week${hidden}</div></div>`);
  stats.push(`<div class="bb-stat delivered"><div class="v">${fmtInt(t.plays)}</div><div class="l">${avd ? "Delivered plays" : "Total plays"}</div>
      ${avd ? `<div class="d${head.ratio < 1 ? " under" : ""}">${esc(versusText(head.ratio))}</div>` : ""}
      ${head && head.launchExcluded ? `<div class="field-hint">Launch day (${esc(niceDate(head.launchDate, { year: false }))}) left out of this: it was a part day.</div>` : ""}</div>`);
  stats.push(`<div class="bb-stat"><div class="v">${fmtHM(t.airtime_s)}</div><div class="l">Total time played</div></div>`);
  if (m.includeFootfall) stats.push(`<div class="bb-stat"><div class="v">${fmtInt(t.impressions)}</div><div class="l">Potential impressions</div></div>`);

  const avdTable = avd ? `<h3 class="bb-h3">Agreed vs delivered</h3><div class="bb-table-wrap"><table class="bb-table">
      <thead><tr><th>Location</th><th>Screens</th><th class="num">Agreed / week</th><th class="num">Agreed (period)</th>
        <th class="num">Delivered</th><th class="num">vs agreed</th></tr></thead><tbody>
      ${avd.locations.map((r) => `<tr><td>${esc(r.location)}</td><td>${esc(r.screens.join(", "))}</td><td class="num">${fmtInt(r.weekly)}</td>
        <td class="num">${fmtInt(r.agreed)}</td><td class="num">${fmtInt(r.delivered)}</td>
        <td class="num">${r.ratio === null ? "–" : `${r.ratio >= 1 ? "+" : ""}${Math.round((r.ratio - 1) * 100)}%`}</td></tr>`).join("")}
      </tbody></table></div>` : "";
  const content = m.byArtworkScreen();
  const contentTable = `<h3 class="bb-h3">By content</h3><div class="bb-table-wrap"><table class="bb-table">
      <thead><tr><th>Content</th><th>Location</th><th class="num">Plays</th><th class="num">Time played</th></tr></thead><tbody>
      ${content.map((r) => `<tr><td>${esc(r.artwork)}</td><td>${esc(r.screen)}</td><td class="num">${fmtInt(r.plays)}</td>
        <td class="num">${fmtHM(r.airtime_s)}</td></tr>`).join("") || `<tr><td colspan="4">No plays found.</td></tr>`}
      </tbody></table></div>`;
  const locTable = m.includeFootfall ? `<h3 class="bb-h3">Potential impressions by location</h3><div class="bb-table-wrap"><table class="bb-table">
      <thead><tr><th>Location</th><th>Screens</th><th>JamBox</th><th class="num">Impressions</th></tr></thead><tbody>
      ${m.impressionsByLocation().map((r) => `<tr><td>${esc(r.location)}</td><td>${esc(r.screens.join(", "))}</td><td>${esc(r.device)}</td>
        <td class="num">${fmtInt(r.impressions)}</td></tr>`).join("")}</tbody></table></div>` : "";

  return `
    <p style="margin:14px 0 0"><strong>${kind} numbers</strong> · ${esc(niceDate(m.start))} – ${esc(niceDate(m.end))} ·
      ${t.days} days · ${t.screens} screens</p>
    <div class="bb-stats">${stats.join("")}</div>
    ${m.warnings.map((w) => `<div class="bb-warn">${esc(w)}</div>`).join("")}
    ${m.warnings.length ? `<p class="field-hint">Check the warnings before sending. They aren't printed on the client report.</p>` : ""}
    <div class="bb-actions">
      <button type="button" class="btn btn-primary" data-act="report">Open report / Save as PDF</button>
      <button type="button" class="btn btn-ghost" data-act="csv-summary">CSV (screen × day)</button>
      <button type="button" class="btn btn-ghost" data-act="csv-plays">Plays by artwork CSV</button>
      ${m.includeFootfall ? `<button type="button" class="btn btn-ghost" data-act="csv-footfall">Hourly footfall CSV</button>` : ""}
    </div>
    ${avdTable}${contentTable}${locTable}`;
}

async function fetchNumbers() {
  const c = savedCampaign();
  const through = $("bb-through").value;
  setMsg("bb-fetch-msg", `Fetching plays from Navori${c.include_footfall ? " and footfall from Datajam" : ""}… this can take up to a minute for long campaigns.`);
  $("bb-fetch").disabled = true;
  try {
    const raw = await api(`/campaigns/${c.id}/data?through=${encodeURIComponent(through)}`);
    state.data = { id: c.id, updated_at: c.updated_at, through: raw.end, raw, model: buildModel(raw) };
    renderResults();
  } catch (e) {
    setMsg("bb-fetch-msg", e.message, true);
    $("bb-fetch").disabled = false;
  }
}

// ---- save / delete
async function saveCampaign() {
  const f = state.form;
  const body = Object.fromEntries(FIELDS.map((k) => [k, f[k]]));
  setMsg("bb-save-msg", "Saving…");
  try {
    const saved = f.id ? await api(`/campaigns/${f.id}`, { method: "PATCH", body }) : await api("/campaigns", { method: "POST", body });
    saved.has_photo = f.has_photo;
    state.campaigns = await api("/campaigns");
    select(saved.id);
    setMsg("bb-save-msg", "Saved.");
    if (f.id) refreshClientAfterSave(saved.id);
  } catch (e) { setMsg("bb-save-msg", e.message, true); }
}

// If the client link is on, rebuild the client's live page straight away so edits (an extra screen,
// new dates, more artwork) show there now rather than at the next hourly refresh.
async function refreshClientAfterSave(id) {
  const sh = state.share;
  if (!sh || sh.id !== id) return;
  await sh.ready;
  if (state.share !== sh || !sh.info || !sh.info.enabled || sh.info.status === "upcoming") return;
  setMsg("bb-save-msg", "Saved. Updating the client's live page too…");
  sh.doneMsg = "Client page updated with your changes.";
  await shareAction(shareRefresh, "Updating the client's live page with your changes (up to a minute)…");
  if (state.share === sh) setMsg("bb-save-msg", sh.msgError ? "Saved, but the client page couldn't update. See Client link below." : "Saved. The client's live page is updated.", sh.msgError);
}

async function deleteCampaign() {
  const f = state.form;
  if (!confirm(`Delete the ${f.client_name} campaign and its photo? This can't be undone. Nothing in Navori or Datajam is affected.`)) return;
  try {
    await api(`/campaigns/${f.id}`, { method: "DELETE" });
    state.campaigns = state.campaigns.filter((c) => c.id !== f.id);
    select(firstCampaignId());
  } catch (e) { setMsg("bb-save-msg", e.message, true); }
}

// ----------------------------------------------------------------------------- screens view
async function loadSources(force = false) {
  if ((state.sources && !force) || state.sourcesLoading) return;
  state.sourcesLoading = true;
  renderScreens();
  try { state.sources = await api("/sources"); } catch (e) { state.sources = { players: [], devices: [], errors: [e.message] }; }
  state.sourcesLoading = false;
  renderScreens();
}

function screenRow(s) {
  const players = [...((state.sources && state.sources.players) || [])];
  if (s.navori_player_id && !players.some((p) => p.id === s.navori_player_id)) players.push({ id: s.navori_player_id, name: "?" });
  const devices = [...((state.sources && state.sources.devices) || [])];
  if (s.datajam_device && !devices.some((d) => d.device === s.datajam_device && d.project === s.datajam_project)) {
    devices.push({ project: s.datajam_project, device: s.datajam_device, location: "?" });
  }
  const devVal = s.datajam_device ? `${s.datajam_project}|${s.datajam_device}` : "";
  const id = s.id || "new";
  return `<tr data-row="${id}">
    <td><input type="text" data-k="name" value="${esc(s.name)}" placeholder="e.g. Quadrant" /></td>
    <td><input type="text" data-k="location" value="${esc(s.location)}" placeholder="e.g. Quadrant Shopping Centre, Swansea" /></td>
    <td><select data-k="player"><option value="">—</option>${players.map((p) => `<option value="${p.id}" ${p.id === s.navori_player_id ? "selected" : ""}>${esc(p.name)} (${p.id})</option>`).join("")}</select></td>
    <td><select data-k="device"><option value="">— none —</option>${devices.map((d) => {
      const v = `${d.project}|${d.device}`;
      return `<option value="${esc(v)}" ${v === devVal ? "selected" : ""}>${esc(d.device)} · ${esc(d.location || "no location")}</option>`;
    }).join("")}</select></td>
    <td><input type="number" min="0" step="1" data-k="a16" value="${s.agreed_week_1_6 ?? ""}" /></td>
    <td><input type="number" min="0" step="1" data-k="a118" value="${s.agreed_week_1_18 ?? ""}" /></td>
    <td style="text-align:center"><input type="checkbox" data-k="active" ${s.active !== false ? "checked" : ""} /></td>
    <td class="act"><button type="button" class="btn btn-ghost" data-act="screen-save" data-id="${id}">Save</button>
      ${s.id ? `<button type="button" class="btn btn-ghost btn-danger" data-act="screen-delete" data-id="${id}">Delete</button>` : ""}</td>
  </tr>`;
}

function renderScreens() {
  const el = $("bb-screens");
  const src = state.sources;
  const health = src && src.devices.length ? `
    <div class="chart-card"><div class="chart-card-head"><h2>JamBox health</h2></div>
      <p class="field-hint" style="margin:-4px 0 10px">From Datajam. <strong>Disabled</strong> means Datajam has stopped counting
        that unit. Email devteam@data-jam.com to re-enable it.</p>
      <div class="bb-table-wrap"><table class="bb-table bb-health"><thead><tr><th>JamBox</th><th>Project</th><th>Location</th>
        <th>Registration</th><th>Last seen (UTC)</th></tr></thead><tbody>
      ${src.devices.map((d) => `<tr><td>${esc(d.device)}</td><td>${esc(d.project)}</td><td>${esc(d.location || "")}</td>
        <td class="${d.status === "Disabled" ? "disabled" : ""}">${esc(d.status || "")}</td><td>${esc(d.last_seen || "never")}</td></tr>`).join("")}
      </tbody></table></div></div>` : "";
  el.innerHTML = `${banner()}
    <div class="chart-card">
      <div class="chart-card-head"><h2>Screens</h2>
        <button type="button" class="btn btn-ghost" data-act="sources-refresh">${state.sourcesLoading ? "Loading lists…" : "Refresh lists from Navori/Datajam"}</button></div>
      <p class="field-hint" style="margin:-4px 0 10px">Each screen links a Navori player (plays) to a Datajam JamBox (footfall).
        <strong>Location</strong> is shown next to potential impressions on the report; the screen <strong>Name</strong> appears in the
        report's Location column. <strong>Agreed / week</strong> is the plays agreed per week for <em>this screen</em> at each package;
        a location's total is the sum of its screens (e.g. Parc Tawe 15,960 at 1/6 = 7,980 per screen).</p>
      ${src && src.errors.length ? src.errors.map((e) => `<div class="bb-warn">${esc(e)}</div>`).join("") : ""}
      <div class="bb-table-wrap"><table class="bb-table bb-screens"><thead><tr>
        <th>Name</th><th>Location</th><th>Navori player</th><th>JamBox</th><th>Agreed / week (1/6)</th><th>Agreed / week (1/18)</th>
        <th>Active</th><th></th></tr></thead><tbody>
        ${state.screens.map(screenRow).join("")}
        ${screenRow({ id: null, name: "", location: "", active: true })}
      </tbody></table></div>
      <p class="field-hint">Use the last row to add a new screen. <span class="bb-msg" id="bb-screens-msg"></span></p>
    </div>
    <div style="height:18px"></div>${health}`;
}

async function saveScreen(id) {
  const row = document.querySelector(`#bb-screens tr[data-row="${id}"]`);
  const v = (k) => row.querySelector(`[data-k="${k}"]`);
  const [project, device] = (v("device").value || "|").split("|");
  const body = {
    name: v("name").value.trim(), location: v("location").value.trim(),
    navori_player_id: v("player").value ? Number(v("player").value) : null,
    datajam_project: project || null, datajam_device: device || null,
    agreed_week_1_6: v("a16").value === "" ? null : Number(v("a16").value),
    agreed_week_1_18: v("a118").value === "" ? null : Number(v("a118").value),
    active: v("active").checked, notes: "",
  };
  const existing = state.screens.find((s) => String(s.id) === String(id));
  if (existing) body.notes = existing.notes || "";
  setMsg("bb-screens-msg", "Saving…");
  try {
    if (id === "new") await api("/screens", { method: "POST", body });
    else await api(`/screens/${id}`, { method: "PATCH", body });
    state.screens = await api("/screens");
    renderScreens();
    setMsg("bb-screens-msg", `Saved ${body.name}.`);
  } catch (e) { setMsg("bb-screens-msg", e.message, true); }
}

async function deleteScreen(id) {
  const s = state.screens.find((x) => String(x.id) === String(id));
  if (!s || !confirm(`Delete the screen “${s.name}”?`)) return;
  try {
    await api(`/screens/${id}`, { method: "DELETE" });
    state.screens = await api("/screens");
    renderScreens();
  } catch (e) { setMsg("bb-screens-msg", e.message, true); }
}

// ----------------------------------------------------------------------------- events
function onClick(e) {
  const tab = e.target.closest("#bb-subtabs .tab-btn");
  if (tab) {
    state.sub = tab.dataset.bb;
    [...$("bb-subtabs").children].forEach((b) => b.setAttribute("aria-selected", String(b === tab)));
    $("bb-reports").hidden = state.sub !== "reports";
    $("bb-screens").hidden = state.sub !== "screens";
    if (state.sub === "screens") { renderScreens(); loadSources(); }
    else if (state.loaded && state.form) renderReports();
    return;
  }
  const el = e.target.closest("[data-act]");
  if (!el) return;
  const f = state.form;
  if (el.dataset.act.startsWith("share-")) { onShareClick(el.dataset.act); return; }
  switch (el.dataset.act) {
    case "new": select("new"); break;
    case "select": select(Number(el.dataset.id)); break;
    case "screen-chip": {
      const sid = Number(el.dataset.sid);
      f.screen_ids = f.screen_ids.includes(sid) ? f.screen_ids.filter((x) => x !== sid) : [...f.screen_ids, sid].sort((a, b) => a - b);
      el.setAttribute("aria-pressed", String(f.screen_ids.includes(sid)));
      loadArtworks(); renderArtworks(); updateSaveState();
      break;
    }
    case "pkg":
      f.share_of_voice = el.dataset.pkg;
      el.parentElement.querySelectorAll(".chip").forEach((c) => c.setAttribute("aria-pressed", String(c === el)));
      updateSaveState();
      break;
    case "art-all":
      f.artworks = [...new Set([...f.artworks, ...visibleArtworks().filter((a) => a.plays !== null).map((a) => a.artwork)])];
      renderArtworks(); updateSaveState();
      break;
    case "art-none": f.artworks = []; renderArtworks(); updateSaveState(); break;
    case "save": saveCampaign(); break;
    case "report-status": setReportStatus(el.dataset.status); break;
    case "delete": deleteCampaign(); break;
    case "photo-remove":
      api(`/campaigns/${f.id}/photo`, { method: "DELETE" }).then(() => {
        state.photo = null; state.focus = [50, 50]; f.has_photo = false;
        const c = savedCampaign(); if (c) c.has_photo = false;
        renderPhoto();
      }).catch((err) => setMsg("bb-photo-msg", err.message, true));
      break;
    case "fetch": fetchNumbers(); break;
    case "report":
      window.open(`/billboard/report.html?id=${state.data.id}&through=${encodeURIComponent(state.data.through)}`, "_blank");
      break;
    case "csv-summary": download(`${reportBasename(state.data.model)}.csv`, summaryCsv(state.data.model)); break;
    case "csv-plays": download(`${reportBasename(state.data.model)}_plays.csv`, playsCsv(state.data.raw)); break;
    case "csv-footfall": download(`${reportBasename(state.data.model)}_footfall_hourly.csv`, footfallCsv(state.data.raw)); break;
    case "sources-refresh": loadSources(true); break;
    case "screen-save": saveScreen(el.dataset.id); break;
    case "screen-delete": deleteScreen(el.dataset.id); break;
    default: break;
  }
}

function onInput(e) {
  const t = e.target;
  if (t.id === "bb-art-filter") { state.filter = t.value; renderArtworks(); return; }
  if (t.id === "bb-list-search") { state.listQuery = t.value; renderList(); return; }
  if (t.id === "bb-share-pw") { if (state.share) state.share.draft = t.value; return; }
  if (t.id === "bb-share-slug") { if (state.share) state.share.slugDraft = t.value; return; }
  const k = t.dataset && t.dataset.f;
  if (!k || !state.form || t.type === "checkbox") return;
  state.form[k] = k === "end_date" && !t.value ? OPEN_END : t.value;
  if (k === "start_date" || k === "end_date") loadArtworks();
  if (k === "artwork_keywords") renderArtworks();
  if (k === "navori_playlist") loadPlaylist();
  updateSaveState();
}

function onChange(e) {
  const t = e.target;
  if (t.dataset && t.dataset.art !== undefined) {
    const a = t.dataset.art;
    const f = state.form;
    f.artworks = t.checked ? [...new Set([...f.artworks, a])] : f.artworks.filter((x) => x !== a);
    $("bb-art-label").innerHTML = `Artworks <span class="required-mark">*</span> <span class="field-hint">(${f.artworks.length} selected)</span>`;
    updateSaveState();
    return;
  }
  if (t.id === "bb-photo-file" && t.files && t.files[0]) { uploadPhoto(t.files[0]); return; }
  const k = t.dataset && t.dataset.f;
  if (k && t.type === "checkbox") {
    state.form[k] = t.checked;
    // Sub-options only apply when their parent is on: grey them out otherwise.
    const sub = { show_agreed: "bb-agreed-line", include_extra_pages: "bb-split" }[k];
    if (sub) {
      $(sub).classList.toggle("off", !t.checked);
      $(sub).querySelector("input").disabled = !t.checked;
    }
    updateSaveState();
  }
}
