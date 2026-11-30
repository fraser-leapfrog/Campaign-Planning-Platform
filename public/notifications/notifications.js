// Notifications bell (top bar). Polls /api/notifications every minute, shows an unread count,
// a dropdown list with a "View all notifications" window (mark each one read there), and (if allowed) a browser pop-up for anything new. Clicking a notification
// opens the campaign on the board, the report in Billboard Reporting, or the Screens tab.
// The rules that create notifications live in worker/notifications.js.

const POLL_MS = 60000;
const POPPED_KEY = "leapfrog.notifications.popped";   // per browser: ids already shown as pop-ups

const ICONS = {
  "new-report": "📝", overdue: "⏰", "live-tomorrow": "🗓️", proofs: "📸", ending: "🏁", artwork: "🎨", hold: "⏸️",
  overbooked: "⚠️", "screen-offline": "📺", "screen-online": "✅", "jambox-offline": "📡", "jambox-online": "✅",
  underdelivery: "📉",
};

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const $ = (id) => document.getElementById(id);

let items = [];
let open = false;
let firstLoad = true;
let allOpen = false;          // the "All notifications" window
let allFilter = "all";        // "all" | "unread"

function ago(isoTime) {
  const mins = Math.max(0, Math.round((Date.now() - Date.parse(isoTime)) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const h = Math.round(mins / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? "yesterday" : `${d} days ago`;
}

function popped() {
  try { return new Set(JSON.parse(localStorage.getItem(POPPED_KEY) || "[]")); } catch (_) { return new Set(); }
}
function savePopped(set) {
  try { localStorage.setItem(POPPED_KEY, JSON.stringify([...set].slice(-500))); } catch (_) { /* storage blocked */ }
}

async function load() {
  let data;
  try {
    const res = await fetch("/api/notifications", { cache: "no-store" });
    if (!res.ok) return;
    data = await res.json();
  } catch (_) { return; }   // offline or signed out: keep what we have
  items = data.items || [];
  renderCount(data.unread || 0);
  if (open) renderPanel();
  if (allOpen) renderAll();
  popUps();
  firstLoad = false;
}

function renderCount(n) {
  const c = $("notif-count");
  c.hidden = n === 0;
  c.textContent = n > 99 ? "99+" : String(n);
  $("notif-bell").setAttribute("aria-label", n ? `Notifications, ${n} unread` : "Notifications");
}

function popUps() {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const seen = popped();
  // On the first load after opening the app, don't flood: only pop things from the last hour.
  const fresh = items.filter((n) => !n.read && !seen.has(n.id)
    && (!firstLoad || Date.now() - Date.parse(n.created_at) < 3600e3));
  for (const n of fresh.slice(0, 3)) {
    try {
      const p = new Notification(n.title, { body: n.body, tag: `leapfrog-${n.id}`, icon: "/icon.png" });
      p.onclick = () => { window.focus(); go(n); p.close(); };
    } catch (_) { /* pop-ups unsupported here */ }
  }
  for (const n of items) if (!n.read) seen.add(n.id);
  savePopped(seen);
}

function renderPanel() {
  const unread = items.filter((n) => !n.read);
  const perm = "Notification" in window ? Notification.permission : "unsupported";
  const row = (n) => `
    <button type="button" class="notif-item${n.read ? "" : " unread"}" data-id="${n.id}">
      <span class="notif-icon" aria-hidden="true">${ICONS[n.kind] || "🔔"}</span>
      <span class="notif-text"><span class="notif-title">${esc(n.title)}</span>
        <span class="notif-body">${esc(n.body)}</span><span class="notif-time">${esc(ago(n.created_at))}</span></span>
    </button>`;
  $("notif-panel").innerHTML = `
    <div class="notif-head"><strong>Notifications</strong>
      ${unread.length ? `<button type="button" class="notif-link" data-notif-act="all">Mark all read</button>` : ""}</div>
    ${perm === "default" ? `<div class="notif-pop">Get a pop-up when something new arrives (while the app is open).
        <button type="button" class="notif-link" data-notif-act="popups">Turn on pop-ups</button></div>` : ""}
    ${perm === "denied" ? `<div class="notif-pop">Pop-ups are blocked for this site in your browser settings.</div>` : ""}
    <div class="notif-list">${items.length ? items.map(row).join("") : `<div class="notif-empty">You're all caught up.</div>`}</div>
    <button type="button" class="notif-viewall" data-notif-act="view-all">View all notifications</button>`;
}

// ---------- "All notifications" window ----------

function fullTime(isoTime) {
  const d = new Date(isoTime);
  return d.toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
}

function ensureAllModal() {
  let el = $("notif-all");
  if (el) return el;
  el = document.createElement("div");
  el.className = "modal-backdrop notif-all-backdrop";
  el.id = "notif-all";
  el.innerHTML = `
    <div class="modal notif-all" role="dialog" aria-modal="true" aria-labelledby="notif-all-title">
      <div class="modal-head">
        <h2 id="notif-all-title">All notifications</h2>
        <button type="button" class="modal-close" data-notif-all="close" aria-label="Close">
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M2 2L12 12M12 2L2 12" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
        </button>
      </div>
      <div class="notif-all-bar" id="notif-all-bar"></div>
      <div class="notif-all-list" id="notif-all-list"></div>
      <p class="notif-all-foot">Showing the last 45 days.</p>
    </div>`;
  document.body.appendChild(el);
  el.addEventListener("click", async (e) => {
    if (e.target === el) { setAllOpen(false); return; }          // click on the dark backdrop
    const act = e.target.closest("[data-notif-all]");
    if (!act) return;
    const what = act.dataset.notifAll;
    if (what === "close") setAllOpen(false);
    else if (what === "filter") { allFilter = act.dataset.filter; renderAll(); }
    else if (what === "all-read") {
      items.forEach((n) => { n.read = true; });
      refreshCounts();
      await markRead({ all: true });
    } else if (what === "read") {
      const n = items.find((x) => String(x.id) === act.dataset.id);
      if (n && !n.read) { n.read = true; refreshCounts(); await markRead({ ids: [n.id] }); }
    } else if (what === "open") {
      const n = items.find((x) => String(x.id) === act.dataset.id);
      if (n) { setAllOpen(false); go(n); }
    }
  });
  return el;
}

function refreshCounts() {
  renderCount(items.filter((n) => !n.read).length);
  if (open) renderPanel();
  if (allOpen) renderAll();
}

function renderAll() {
  const unread = items.filter((n) => !n.read).length;
  const shown = allFilter === "unread" ? items.filter((n) => !n.read) : items;
  $("notif-all-bar").innerHTML = `
    <div class="notif-chips" role="group" aria-label="Show">
      <button type="button" class="notif-chip" data-notif-all="filter" data-filter="all" aria-pressed="${allFilter === "all"}">All <span>${items.length}</span></button>
      <button type="button" class="notif-chip" data-notif-all="filter" data-filter="unread" aria-pressed="${allFilter === "unread"}">Unread <span>${unread}</span></button>
    </div>
    ${unread ? `<button type="button" class="notif-link" data-notif-all="all-read">Mark all as read</button>` : ""}`;
  const row = (n) => `
    <div class="notif-all-row${n.read ? "" : " unread"}">
      <button type="button" class="notif-all-open" data-notif-all="open" data-id="${n.id}" title="Open">
        <span class="notif-icon" aria-hidden="true">${ICONS[n.kind] || "🔔"}</span>
        <span class="notif-text"><span class="notif-title">${esc(n.title)}</span>
          <span class="notif-body">${esc(n.body)}</span>
          <span class="notif-time">${esc(ago(n.created_at))} · ${esc(fullTime(n.created_at))}</span></span>
      </button>
      ${n.read
        ? `<span class="notif-all-state">Read</span>`
        : `<button type="button" class="notif-all-mark" data-notif-all="read" data-id="${n.id}">Mark as read</button>`}
    </div>`;
  $("notif-all-list").innerHTML = shown.length ? shown.map(row).join("")
    : `<div class="notif-empty">${allFilter === "unread" ? "No unread notifications. You're all caught up." : "No notifications in the last 45 days."}</div>`;
}

function setAllOpen(v) {
  allOpen = v;
  const el = ensureAllModal();
  el.classList.toggle("open", v);
  document.body.style.overflow = v ? "hidden" : "";
  if (v) {
    setOpen(false);
    renderAll();
    el.querySelector(".modal-close").focus();
  } else {
    $("notif-bell").focus();
  }
}

async function markRead(body) {
  try {
    await fetch("/api/notifications/read", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch (_) { /* next poll will tidy up */ }
}

function go(n) {
  if (!n.read) { n.read = true; markRead({ ids: [n.id] }); renderCount(items.filter((x) => !x.read).length); }
  setOpen(false);
  const board = window.LeapfrogBoard;
  if (n.link_type === "report" && window.Billboard) window.Billboard.openReport(n.link_id);
  else if (n.link_type === "screens" && window.Billboard) window.Billboard.openScreens();
  else if (n.link_type === "board" && board) {
    if (n.link_id) board.openCampaign(n.link_id) || board.showPage("campaign");
    else board.showAnalytics();
  }
}

function setOpen(v) {
  open = v;
  $("notif-panel").hidden = !v;
  $("notif-bell").setAttribute("aria-expanded", String(v));
  if (v) renderPanel();
}

function init() {
  const bell = $("notif-bell");
  if (!bell) return;
  bell.addEventListener("click", (e) => { e.stopPropagation(); setOpen(!open); });
  $("notif-panel").addEventListener("click", async (e) => {
    e.stopPropagation();
    const act = e.target.closest("[data-notif-act]");
    if (act && act.dataset.notifAct === "all") {
      items.forEach((n) => { n.read = true; });
      renderCount(0); renderPanel();
      await markRead({ all: true });
      return;
    }
    if (act && act.dataset.notifAct === "view-all") { setAllOpen(true); return; }
    if (act && act.dataset.notifAct === "popups") {
      try { await Notification.requestPermission(); } catch (_) { /* ignore */ }
      if (Notification.permission === "granted") savePopped(new Set(items.map((n) => n.id)));   // only new ones from now on
      renderPanel();
      return;
    }
    const item = e.target.closest(".notif-item");
    if (item) go(items.find((n) => String(n.id) === item.dataset.id));
  });
  document.addEventListener("click", () => { if (open) setOpen(false); });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (allOpen) setAllOpen(false);
    else if (open) setOpen(false);
  });
  load();
  setInterval(() => { if (document.visibilityState === "visible") load(); }, POLL_MS);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") load(); });
}

init();
