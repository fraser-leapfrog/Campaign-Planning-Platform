// Paid Socials → "Client dashboard" card on each client's sub-tab (not Leapfrog's own): the live,
// password-protected results page at leapfrogadvertising.com/reports/<slug>, with the client's logo and
// main colour. API: /api/client-dash/:client (worker/client-dash.js). The page itself: public/client/dash.*.
// index.html calls window.ClientDash.show(client, containerId) when the sub-tab opens.

const cards = new Map();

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

export async function show(client, containerId) {
  let c = cards.get(client);
  if (!c) { c = new Card(client, document.getElementById(containerId)); cards.set(client, c); }
  await c.load();
}

class Card {
  constructor(client, root) {
    this.client = client; this.root = root;
    this.s = null; this.open = false; this.busy = false; this.msg = ""; this.err = false;
    this.draft = {};   // unsaved changes: password, slug, colour, logo
  }

  async load() {
    try {
      const res = await fetch(`/api/client-dash/${this.client}`, { headers: { Accept: "application/json" }, cache: "no-store" });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || "The server said " + res.status);
      this.s = d;
    } catch (e) { this.msg = "Couldn't load the dashboard settings: " + e.message; this.err = true; }
    this.render();
  }

  async save(patch, done) {
    this.busy = true; this.msg = ""; this.render();
    try {
      const res = await fetch(`/api/client-dash/${this.client}`, {
        method: "PUT", headers: { "content-type": "application/json", "X-Requested-With": "pond" }, body: JSON.stringify(patch) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || "The server said " + res.status);
      this.s = d; this.draft = {}; this.msg = done || "Saved."; this.err = false;
    } catch (e) { this.msg = e.message; this.err = true; }
    this.busy = false; this.render();
  }

  render() {
    const s = this.s;
    if (!s) return this.root.replaceChildren(el("div", { class: "chart-card cd-card" }, this.msg || "Loading the client dashboard…"));
    const colour = this.draft.colour || s.colour;
    const logo = this.draft.logo !== undefined ? this.draft.logo : s.logo;
    const url = s.public_url;

    const head = el("div", { class: "cd-head" },
      el("div", { class: "cd-title" },
        el("h2", {}, "Client dashboard"),
        el("span", { class: "cd-pill " + (s.enabled ? "cd-on" : "cd-off") }, s.enabled ? "On" : "Off"),
        el("span", { class: "cd-muted" }, `A live results page for ${s.name}, with their logo and colour. Signs in with a password.`)),
      el("div", { class: "cd-actions" },
        s.enabled && url ? el("button", { type: "button", class: "btn btn-ghost", onclick: (e) => copy(url, e.currentTarget) }, "Copy link") : null,
        s.enabled && s.path ? el("a", { class: "btn btn-ghost", href: s.path, target: "_blank", rel: "noopener" }, "Preview") : null,
        el("button", { type: "button", class: "btn btn-ghost", "aria-expanded": String(this.open), onclick: () => { this.open = !this.open; this.render(); } },
          this.open ? "Close settings" : "Settings")));

    const parts = [head];
    if (s.enabled && url) parts.push(el("div", { class: "cd-link" }, el("code", {}, url)));
    if (s.has_password) parts.push(this.passwordLine());
    if (this.open) parts.push(this.form(colour, logo));
    if (this.msg) parts.push(el("div", { class: "cd-msg" + (this.err ? " cd-err" : ""), role: this.err ? "alert" : "status" }, this.msg));
    this.root.replaceChildren(el("div", { class: "chart-card cd-card", style: `--cd-accent:${colour}` }, parts));
  }

  passwordLine() {
    const s = this.s;
    if (!s.password) {
      return el("div", { class: "cd-pass" }, el("span", { class: "cd-k" }, "Password"),
        el("span", { class: "cd-muted" }, "Set before passwords were shown here, so it can't be read back. Set a new one in Settings to see it."));
    }
    const shown = el("code", { class: "cd-secret" }, this.showPass ? s.password : "••••••••••");
    return el("div", { class: "cd-pass" }, el("span", { class: "cd-k" }, "Password"), shown,
      el("button", { type: "button", class: "btn btn-ghost cd-small", onclick: () => { this.showPass = !this.showPass; this.render(); } }, this.showPass ? "Hide" : "Show"),
      el("button", { type: "button", class: "btn btn-ghost cd-small", onclick: (e) => copy(s.password, e.currentTarget) }, "Copy password"));
  }

  form(colour, logo) {
    const s = this.s;
    const slug = el("input", { type: "text", value: this.draft.slug ?? s.slug ?? "", placeholder: "made for you when you save", spellcheck: "false",
      oninput: (e) => { this.draft.slug = e.target.value; } });
    const pass = el("input", { type: "text", autocomplete: "off", value: this.draft.password || "", placeholder: s.has_password ? "Set (type to change it)" : "At least 6 characters",
      oninput: (e) => { this.draft.password = e.target.value; } });
    const picker = el("input", { type: "color", value: colour, "aria-label": "Main colour" });
    const hex = el("input", { type: "text", value: colour, maxlength: "7", class: "cd-hex", "aria-label": "Main colour (hex)", spellcheck: "false" });
    picker.addEventListener("input", () => { hex.value = picker.value; this.draft.colour = picker.value; this.root.firstChild.style.setProperty("--cd-accent", picker.value); });
    hex.addEventListener("input", () => { if (/^#[0-9a-f]{6}$/i.test(hex.value)) { picker.value = hex.value; this.draft.colour = hex.value.toLowerCase(); this.root.firstChild.style.setProperty("--cd-accent", hex.value); } });
    const file = el("input", { type: "file", accept: "image/png,image/jpeg,image/webp", class: "cd-file" });
    file.addEventListener("change", async () => {
      const f = file.files && file.files[0];
      if (!f) return;
      try { this.draft.logo = await shrink(f); this.msg = ""; this.err = false; }
      catch (e) { this.msg = e.message; this.err = true; }
      this.render();
    });

    const changed = Object.keys(this.draft).length > 0;
    return el("div", { class: "cd-form" },
      el("div", { class: "cd-grid" },
        el("label", { class: "cd-field" }, el("span", {}, "Address"), el("div", { class: "cd-slug" }, el("span", { class: "cd-muted" }, "leapfrogadvertising.com/reports/"), slug)),
        el("div", { class: "cd-field" }, el("span", {}, "Password for the client"),
          el("div", { class: "cd-slug" }, pass, el("button", { type: "button", class: "btn btn-ghost cd-small", onclick: () => {
            this.draft.password = makePassword(); this.render();
          } }, "Make one"))),
        el("div", { class: "cd-field" }, el("span", {}, "Main colour"), el("div", { class: "cd-colour" }, picker, hex,
          s.custom_colour || this.draft.colour ? el("button", { type: "button", class: "linklike cd-small", onclick: () => this.save({ colour: null }, "Colour reset.") }, "Reset") : null)),
        el("div", { class: "cd-field" }, el("span", {}, "Logo"),
          el("div", { class: "cd-logo" },
            logo ? el("img", { src: logo, alt: "Logo preview" }) : el("span", { class: "cd-muted" }, "No logo yet: the client's name is shown instead."),
            el("label", { class: "btn btn-ghost cd-upload" }, logo ? "Replace" : "Upload", file),
            logo ? el("button", { type: "button", class: "linklike cd-small", onclick: () => { if (this.draft.logo) { delete this.draft.logo; this.render(); } else this.save({ logo: null }, "Logo removed."); } }, "Remove") : null),
          el("span", { class: "cd-muted" }, "PNG with a transparent background works best. It's shrunk to fit."))),
      el("div", { class: "cd-row" },
        el("button", { type: "button", class: "btn", disabled: this.busy || !changed ? "" : null, onclick: () => this.save(this.patch()) }, this.busy ? "Saving…" : "Save changes"),
        s.enabled
          ? el("button", { type: "button", class: "btn btn-ghost", disabled: this.busy ? "" : null, onclick: () => this.save({ ...this.patch(), enabled: false }, "Dashboard turned off. The link no longer opens.") }, "Turn off")
          : el("button", { type: "button", class: "btn btn-ghost", disabled: this.busy ? "" : null, onclick: () => this.save({ ...this.patch(), enabled: true }, "Dashboard is on. Copy the link and send it with the password.") }, "Turn on")));
  }

  patch() {
    const p = {};
    if (this.draft.password) p.password = this.draft.password;
    if (this.draft.slug !== undefined && this.draft.slug.trim()) p.slug = this.draft.slug.trim();
    if (this.draft.colour) p.colour = this.draft.colour;
    if (this.draft.logo !== undefined) p.logo = this.draft.logo;
    return p;
  }
}

// Shrink an uploaded logo to at most 800 × 300 px, as PNG (keeps transparency), or WebP if that's still big.
async function shrink(f) {
  if (!/^image\/(png|jpeg|webp)$/.test(f.type)) throw new Error("Upload a PNG, JPEG or WebP image.");
  if (f.size > 15e6) throw new Error("That image is too big (over 15 MB).");
  const url = URL.createObjectURL(f);
  try {
    const img = await new Promise((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => bad(new Error("Couldn't read that image.")); i.src = url; });
    const scale = Math.min(1, 800 / img.naturalWidth, 300 / img.naturalHeight);
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(img.naturalWidth * scale)); c.height = Math.max(1, Math.round(img.naturalHeight * scale));
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    let data = c.toDataURL("image/png");
    if (data.length > 600_000) data = c.toDataURL("image/webp", 0.9);
    if (data.length > 690_000) throw new Error("That logo is still too big after shrinking. Try a simpler image.");
    return data;
  } finally { URL.revokeObjectURL(url); }
}

// Easy to read out and type: no 0/O, 1/l/I. 12 characters ≈ 70 bits.
function makePassword() {
  const chars = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const n = crypto.getRandomValues(new Uint32Array(12));
  const raw = [...n].map((x) => chars[x % chars.length]).join("");
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
}

async function copy(text, btn) {
  try { await navigator.clipboard.writeText(text); const was = btn.textContent; btn.textContent = "Copied"; setTimeout(() => { btn.textContent = was; }, 1500); }
  catch (_) { prompt("Copy the link:", text); }
}

window.ClientDash = { show };
