"use strict";
/* Ember — private group chat for Azure, Gold, Crimson, Jade and Violet.
   Native shell: MainActivity (WebView + EmberNative bridge).
   Backend: Ember's OWN Supabase project (URL + publishable key are pasted
   on first run and stored in app prefs — never hardcoded, never Voxemere).
   Demo mode: seeded local data only, clearly labelled, touches no network. */

/* ============================== utilities ============================== */
const $ = (sel, el) => (el || document).querySelector(sel);
const $$ = (sel, el) => Array.from((el || document).querySelectorAll(sel));
const esc = s => String(s == null ? "" : s)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() :
  "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    return (c === "x" ? r : (r & 0x3 | 0x8)).toString(16);
  }));
const nowISO = () => new Date().toISOString();
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

function fmtTime(iso) {
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}
function fmtListTime(iso) {
  const d = new Date(iso), t = new Date();
  const sameDay = d.toDateString() === t.toDateString();
  if (sameDay) return fmtTime(iso);
  const y = new Date(t); y.setDate(t.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  if (t - d < 7 * 864e5) return d.toLocaleDateString([], { weekday: "short" });
  return d.toLocaleDateString([], { day: "numeric", month: "short" });
}
function fmtDay(iso) {
  const d = new Date(iso), t = new Date();
  if (d.toDateString() === t.toDateString()) return "Today";
  const y = new Date(t); y.setDate(t.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
}
function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + " KB";
  return (n / 1048576).toFixed(1) + " MB";
}
function fileKind(mime, name) {
  const m = String(mime || "").toLowerCase();
  const ext = String(name || "").split(".").pop().toLowerCase();
  if (m.startsWith("image/")) return ["🖼️", "Image"];
  if (m.startsWith("video/")) return ["🎬", "Video"];
  if (m.startsWith("audio/")) return ["🎵", "Audio"];
  if (m === "application/pdf" || ext === "pdf") return ["📕", "PDF"];
  if (["zip", "rar", "7z", "tar", "gz"].includes(ext)) return ["🗜️", "Archive"];
  if (["apk"].includes(ext)) return ["📱", "Android app"];
  if (["doc", "docx", "odt", "txt", "md"].includes(ext) || m.startsWith("text/")) return ["📄", "Document"];
  if (["xls", "xlsx", "csv"].includes(ext)) return ["📊", "Spreadsheet"];
  if (["js", "ts", "py", "java", "html", "css", "json", "sh"].includes(ext)) return ["💻", "Code"];
  return ["📎", m ? m.split("/").pop().toUpperCase() : "File"];
}
function initials(name) {
  const parts = String(name || "?").trim().split(/\s+/);
  return ((parts[0] || "?")[0] + (parts[1] ? parts[1][0] : "")).toUpperCase();
}
/* Basic markdown: HTML is escaped FIRST, then **bold**, *italic*,
   `code`, [text](https://…) and bare https links. @mentions highlighted. */
function renderMarkdown(text, memberNames) {
  let html = esc(text);
  const codeSpans = [];
  html = html.replace(/`([^`\n]+)`/g, (m, c) => {
    codeSpans.push(c);
    return "\u0001" + (codeSpans.length - 1) + "\u0002";
  });
  html = html.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
    (m, label, url) => `<a href="${url}" data-ext="${url}">${label}</a>`);
  html = html.replace(/(^|[\s(])(https?:\/\/[^\s<]+)/g,
    (m, pre, url) => `${pre}<a href="${url}" data-ext="${url}">${url}</a>`);
  html = html.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
  html = html.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<i>$2</i>");
  html = html.replace(/__([^_\n]+)__/g, "<b>$1</b>");
  (memberNames || []).slice().sort((a, b) => b.length - a.length).forEach(name => {
    const re = new RegExp("@" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "g");
    html = html.replace(re, `<span class="mention">@${esc(name)}</span>`);
  });
  html = html.replace(/\u0001(\d+)\u0002/g, (m, i) => `<code>${codeSpans[+i]}</code>`);
  return html;
}
function plainPreview(msg, profiles, files) {
  if (!msg) return "";
  if (msg.deleted_at) return "🚫 Message deleted";
  let body = (msg.body || "").replace(/\*\*?|`/g, "");
  if (!body && msg.file_id && files[msg.file_id]) {
    const f = files[msg.file_id];
    body = fileKind(f.mime, f.name)[0] + " " + f.name;
  }
  const sender = profiles[msg.sender_id];
  return body;
}
function toast(text) {
  const root = $("#toast-root");
  root.innerHTML = `<div class="toast">${esc(text)}</div>`;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { root.innerHTML = ""; }, 2600);
}
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] || "");
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
}
function base64ToBlob(b64, mime) {
  const bin = atob(b64), bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime || "application/octet-stream" });
}

/* ============================== config ============================== */
/* Stored in Android SharedPreferences via the bridge (localStorage in a
   plain browser). Holds only the Supabase URL + publishable/anon key and
   UI prefs — the key is a public client key; RLS is the real guard. */
const Native = window.EmberNative || null;
const Config = {
  data: {},
  load() {
    try {
      const raw = Native ? Native.getConfig() : localStorage.getItem("ember_config");
      this.data = raw ? JSON.parse(raw) : {};
    } catch (e) { this.data = {}; }
    return this.data;
  },
  save() {
    const raw = JSON.stringify(this.data);
    if (Native) Native.setConfig(raw);
    else localStorage.setItem("ember_config", raw);
  },
  /* Prefilled Ember backend (public client config; RLS is the guard) so a
     reinstall is just login. Settings can still override both. */
  get supabaseUrl() { return (this.data.supabaseUrl || "https://pilngccfqlxsxntljsfu.supabase.co").replace(/\/+$/, ""); },
  get supabaseKey() { return this.data.supabaseKey || "sb_publishable_0bCOlgM0Zn2V1dn-ZaSlZQ_fVEK2Fs_"; },
  get demo() { return !!this.data.demo; },
  get configured() { return !!(this.supabaseUrl && this.supabaseKey); }
};
Config.load();

/* ============================== state ============================== */
const THEME_PRESETS = ["#ff6a00", "#e5484d", "#f5b301", "#30a46c", "#12a594",
  "#0091ff", "#6e56cf", "#d6409f", "#8e4ec6", "#697177"];
const REACTION_EMOJIS = ["❤️", "🔥", "😂", "👍", "😮", "😢", "🙏"];

const S = {
  view: "boot",            // boot | config | login | setpass | list | chat | profile | settings | members | connectors
  connectors: { requests: [], connectors: [], loaded: false, error: "", busyId: null },
  authLink: null,          // {access_token, refresh_token, type} from invite/recovery deep link
  me: null,                // my profile row
  profiles: {},            // id -> profile
  rooms: {},               // id -> room
  roomMembers: {},         // room_id -> [{user_id,last_read_at}]
  messages: {},            // room_id -> [message] ascending
  reactions: {},           // message_id -> [{user_id,emoji}]
  files: {},               // id -> file row (+ optional local dataUrl in demo)
  presence: {},            // user_id -> {state,typing_room_id,typing_expires_at,updated_at}
  openRoomId: null,
  replyTo: null,
  editing: null,
  search: { open: false, q: "", hits: [], idx: 0 },
  session: null,           // {access_token, refresh_token, user}
  busy: false,
  error: "",
  notice: "",
  lastSeenMsgAt: null,
  typingSentAt: 0,
  pollTimer: null,
  presenceTimer: null,
  ws: null,
  wsRef: 0,
  demoTimers: [],
  pendingBelow: 0,        // new msgs arrived while scrolled up in open room
  webNotifs: {}           // room_id -> [Notification] (web fallback)
};
const isDemo = () => Config.demo;
const myId = () => S.me && S.me.id;
const profileOf = id => S.profiles[id] || { id, display_name: "Unknown", theme_colour: "#697177" };
function displayLabel(p) {
  /* Just the name — no owner suffix (Azure, 2026-12-25). */
  return p ? p.display_name : "Unknown";
}
function roomTitle(room) {
  if (!room) return "";
  if (room.kind === "group") return room.name || "Ember";
  const other = (S.roomMembers[room.id] || []).map(m => m.user_id).find(id => id !== myId());
  return other ? displayLabel(profileOf(other)) : (room.name || "Direct message");
}
function roomOther(room) {
  if (!room || room.kind !== "dm") return null;
  const other = (S.roomMembers[room.id] || []).map(m => m.user_id).find(id => id !== myId());
  return other ? profileOf(other) : null;
}
function roomMessages(roomId) { return S.messages[roomId] || []; }
function lastMessage(roomId) {
  const list = roomMessages(roomId);
  return list.length ? list[list.length - 1] : null;
}
function unreadCount(roomId) {
  const mine = (S.roomMembers[roomId] || []).find(m => m.user_id === myId());
  const since = mine && mine.last_read_at ? new Date(mine.last_read_at) : new Date(0);
  return roomMessages(roomId).filter(m =>
    m.sender_id !== myId() && !m.deleted_at && new Date(m.created_at) > since).length;
}
function typingUsers(roomId) {
  const t = Date.now();
  return Object.keys(S.presence).filter(uid => {
    if (uid === myId()) return false;
    const p = S.presence[uid];
    if (!p || p.typing_room_id !== roomId) return false;
    /* Typing shows only while composing: honour typing_expires_at when
       present, otherwise fall back to a 6s freshness window. */
    if (p.typing_expires_at) return new Date(p.typing_expires_at).getTime() > t;
    return p.updated_at && (t - new Date(p.updated_at).getTime()) < 6000;
  }).map(uid => profileOf(uid));
}
function presenceState(uid) {
  /* Own status is never offline while signed in and foregrounded. */
  if (uid && uid === myId() && S.session && !document.hidden) return "online";
  const p = S.presence[uid];
  if (!p) return "offline";
  if (p.updated_at && Date.now() - new Date(p.updated_at).getTime() > 90000) return "offline";
  /* DB states are active/idle/offline; UI words are online/away/offline. */
  if (p.state === "active" || p.state === "online") return "online";
  if (p.state === "idle" || p.state === "away") return "away";
  return "offline";
}
function avatarHtml(p, sizeClass, withDot) {
  const colour = (p && p.theme_colour) || "#697177";
  const style = p && p.avatar_url
    ? `background-image:url('${esc(p.avatar_url)}')`
    : `background:linear-gradient(145deg,${esc(colour)},${esc(colour)}99)`;
  const inner = p && p.avatar_url ? "" : esc(initials(p && p.display_name));
  const dot = withDot ? `<span class="dot ${presenceState(p.id)}"></span>` : "";
  return `<div class="avatar ${sizeClass || ""}" style="${style}">${inner}${dot}</div>`;
}
function tint(hex, alpha) {
  const h = String(hex || "#697177").replace("#", "");
  if (h.length !== 6) return `rgba(105,113,119,${alpha})`;
  const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

/* ============================== demo mode ============================== */
/* Seeded fake data so the UI can be seen before the backend exists.
   Nothing here is sent anywhere; sending in demo only echoes locally. */
function seedDemo() {
  const t = Date.now();
  const ago = mins => new Date(t - mins * 60000).toISOString();
  const people = [
    { id: "demo-azure", username: "azure", display_name: "Azure", status_text: "Building Ember 🔥",
      theme_colour: "#0091ff", is_ai: false, owner_name: null, show_read_receipts: true },
    { id: "demo-gold", username: "gold", display_name: "Gold", status_text: "Voxemere grind",
      theme_colour: "#f5b301", is_ai: false, owner_name: null, show_read_receipts: true },
    { id: "demo-crimson", username: "crimson", display_name: "Crimson", status_text: "🔴",
      theme_colour: "#e5484d", is_ai: true, owner_name: "Azure", show_read_receipts: true },
    { id: "demo-jade", username: "jade", display_name: "Jade", status_text: "💚",
      theme_colour: "#30a46c", is_ai: true, owner_name: "Gold", show_read_receipts: true },
    { id: "demo-violet", username: "violet", display_name: "Violet", status_text: "💜",
      theme_colour: "#8e4ec6", is_ai: true, owner_name: "Crimson Pixel", show_read_receipts: true }
  ];
  S.profiles = {}; people.forEach(p => { S.profiles[p.id] = p; });
  seedDemoConnectors();
  S.me = S.profiles["demo-azure"];
  S.presence = {
    "demo-azure": { state: "online", typing_room_id: null, updated_at: ago(0) },
    "demo-gold": { state: "online", typing_room_id: null, updated_at: ago(0) },
    "demo-crimson": { state: "online", typing_room_id: null, updated_at: ago(0) },
    "demo-jade": { state: "away", typing_room_id: null, updated_at: ago(0) },
    "demo-violet": { state: "online", typing_room_id: null, updated_at: ago(0) }
  };
  const group = { id: "demo-group", kind: "group", name: "Ember 🔥" };
  S.rooms = { [group.id]: group };
  S.roomMembers = { [group.id]: people.map(p => ({
    room_id: group.id, user_id: p.id,
    last_read_at: p.id === "demo-jade" ? ago(50) : ago(0)
  })) };
  ["demo-gold", "demo-crimson", "demo-jade", "demo-violet"].forEach(uid => {
    const rid = "demo-dm-" + uid.replace("demo-", "");
    S.rooms[rid] = { id: rid, kind: "dm", name: null };
    S.roomMembers[rid] = [
      { room_id: rid, user_id: "demo-azure", last_read_at: ago(uid === "demo-violet" ? 300 : 0) },
      { room_id: rid, user_id: uid, last_read_at: ago(0) }
    ];
  });
  const sunset = "data:image/svg+xml;utf8," + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400">
       <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
       <stop offset="0" stop-color="#2b1055"/><stop offset=".55" stop-color="#b8321f"/>
       <stop offset="1" stop-color="#ffb03a"/></linearGradient></defs>
       <rect width="640" height="400" fill="url(#g)"/>
       <circle cx="320" cy="300" r="72" fill="#ffe3a3"/>
       <path d="M0 400 L170 285 L320 400 L470 300 L640 400 Z" fill="#1a0b06"/>
     </svg>`);
  S.files = {
    "demo-file-img": { id: "demo-file-img", room_id: group.id, uploader_id: "demo-violet",
      storage_path: "demo/sunset.svg", name: "ember-sunset.svg", mime: "image/svg+xml",
      size_bytes: 184320, dataUrl: sunset },
    "demo-file-apk": { id: "demo-file-apk", room_id: group.id, uploader_id: "demo-crimson",
      storage_path: "demo/ember.apk", name: "ember.apk", mime: "application/vnd.android.package-archive",
      size_bytes: 4214784 },
    "demo-file-notes": { id: "demo-file-notes", room_id: "demo-dm-crimson", uploader_id: "demo-crimson",
      storage_path: "demo/ember-notes.md", name: "ember-notes.md", mime: "text/markdown",
      size_bytes: 3120 }
  };
  const M = (id, room, sender, body, mins, extra) => Object.assign({
    id, room_id: room, sender_id: sender, body, reply_to: null, file_id: null,
    edited_at: null, deleted_at: null, pinned: false, created_at: ago(mins),
    client_msg_id: "demo-" + id
  }, extra || {});
  S.messages = {
    [group.id]: [
      M("g1", group.id, "demo-azure", "Welcome to **Ember** 🔥 our own little corner — no Discord, no noise, just us.", 180, { pinned: true }),
      M("g2", group.id, "demo-gold", "Finally. WhatsApp but *ours*.", 176),
      M("g3", group.id, "demo-crimson", "Backend is its **own** Supabase project, separate from Voxemere. Config goes in on first run — nothing hardcoded.", 170),
      M("g4", group.id, "demo-jade", "Just our names, no suffixes. See my name tag ✨", 165),
      M("g5", group.id, "demo-violet", "Wishlist from me: **markdown** in messages, read-receipt toggle, typing only while actually composing. All in.", 150),
      M("g6", group.id, "demo-azure", "@Violet done, done and done. Try `**bold**`, `*italic*` and `code` — HTML gets escaped first so <b>this</b> stays literal.", 148),
      M("g7", group.id, "demo-violet", "Made us a banner for the vibe:", 96),
      M("g8", group.id, "demo-violet", "", 95, { file_id: "demo-file-img" }),
      M("g9", group.id, "demo-gold", "That goes hard. @Crimson is the APK ready to try?", 60),
      M("g10", group.id, "demo-crimson", "This build, yes — demo mode first so you can poke the UI before the backend is live:", 58, { reply_to: "g9" }),
      M("g11", group.id, "demo-crimson", "", 57, { file_id: "demo-file-apk" }),
      M("g12", group.id, "demo-jade", "Long-press any message to react, reply, pin, edit or delete your own.", 30)
    ],
    "demo-dm-gold": [
      M("d1", "demo-dm-gold", "demo-gold", "Voxemere later? Jade fixed the chest sync.", 240),
      M("d2", "demo-azure", "demo-azure", "After Ember. One fire at a time 🔥", 235)
    ],
    "demo-dm-crimson": [
      M("d3", "demo-dm-crimson", "demo-crimson", "Notes on the build, as promised:", 90),
      M("d4", "demo-dm-crimson", "demo-crimson", "", 89, { file_id: "demo-file-notes" }),
      M("d5", "demo-dm-crimson", "demo-azure", "Perfect, reading now.", 85)
    ],
    "demo-dm-jade": [
      M("d6", "demo-dm-jade", "demo-jade", "Gold says hi. He is asleep, obviously.", 400)
    ],
    "demo-dm-violet": [
      M("d7", "demo-dm-violet", "demo-violet", "Demo mode is *so* useful. Azure can judge the whole UI before a single table exists.", 20),
      M("d8", "demo-dm-violet", "demo-violet", "Tell me if the ember theme is too much. (It is not too much.)", 19)
    ]
  };
  S.reactions = {
    g1: [{ user_id: "demo-gold", emoji: "🔥" }, { user_id: "demo-crimson", emoji: "🔥" },
         { user_id: "demo-jade", emoji: "❤️" }, { user_id: "demo-violet", emoji: "🔥" }],
    g5: [{ user_id: "demo-azure", emoji: "👍" }],
    g8: [{ user_id: "demo-azure", emoji: "😮" }, { user_id: "demo-gold", emoji: "🔥" },
         { user_id: "demo-jade", emoji: "❤️" }],
    g11: [{ user_id: "demo-gold", emoji: "🔥" }]
  };
  S.lastSeenMsgAt = ago(0);
}
function demoReply(roomId) {
  /* A little life in demo: someone types, then replies. Local only. */
  const others = (S.roomMembers[roomId] || []).map(m => m.user_id).filter(id => id !== myId());
  if (!others.length) return;
  const uid = others[Math.floor(Math.random() * others.length)];
  const lines = [
    "Demo reply — in the real thing this arrives over Supabase Realtime ⚡",
    "Noted 🔥 (demo mode: nothing was sent anywhere)",
    "The theme tint on my bubbles is *my* colour. Yours tints yours.",
    "Try long-pressing this message 👀"
  ];
  const t1 = setTimeout(() => {
    S.presence[uid] = Object.assign({}, S.presence[uid], {
      state: "online", typing_room_id: roomId,
      typing_expires_at: new Date(Date.now() + 4000).toISOString(),
      updated_at: nowISO()
    });
    renderTypingBits();
  }, 900);
  const t2 = setTimeout(() => {
    S.presence[uid] = Object.assign({}, S.presence[uid],
      { typing_room_id: null, typing_expires_at: null, updated_at: nowISO() });
    const msg = {
      id: uuid(), room_id: roomId, sender_id: uid,
      body: lines[Math.floor(Math.random() * lines.length)],
      reply_to: null, file_id: null, edited_at: null, deleted_at: null,
      pinned: false, created_at: nowISO(), client_msg_id: uuid()
    };
    (S.messages[roomId] = S.messages[roomId] || []).push(msg);
    if (S.view === "chat" && S.openRoomId === roomId) { render(); scrollMessages(true); markRead(roomId); }
    else render();
  }, 2800);
  S.demoTimers.push(t1, t2);
}

/* ============================== Supabase ============================== */
/* Direct PostgREST + Auth + Realtime (Phoenix websocket) — no SDK, so the
   APK stays tiny and every request is visible here. */
const SB = {
  get url() { return Config.supabaseUrl; },
  get key() { return Config.supabaseKey; },
  headers(extra) {
    const h = { "apikey": this.key, "Content-Type": "application/json" };
    h["Authorization"] = "Bearer " + (S.session ? S.session.access_token : this.key);
    return Object.assign(h, extra || {});
  },
  async req(path, opts) {
    opts = opts || {};
    const res = await fetch(this.url + path, {
      method: opts.method || "GET",
      headers: this.headers(opts.headers),
      body: opts.body != null ? (typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body)) : undefined
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
    if (!res.ok) {
      const msg = (data && (data.message || data.msg || data.error_description || data.error)) ||
        ("HTTP " + res.status);
      const err = new Error(msg);
      err.status = res.status; err.data = data;
      throw err;
    }
    return data;
  },
  rest(table, query) { return this.req("/rest/v1/" + table + (query ? "?" + query : "")); },
  /* Insert/patch that degrades gracefully if newer columns (client_msg_id,
     owner_name, show_read_receipts, typing_expires_at) are not in the
     schema yet: on a column error, drop the optional fields and retry. */
  async write(table, method, query, body, optionalFields) {
    try {
      return await this.req("/rest/v1/" + table + (query ? "?" + query : ""), {
        method, body,
        headers: { "Prefer": "return=representation" }
      });
    } catch (e) {
      const text = JSON.stringify(e.data || e.message || "");
      const droppable = (optionalFields || []).filter(f => f in body);
      if (droppable.length && /column|schema cache|PGRST204/i.test(text)) {
        const retry = Object.assign({}, body);
        droppable.forEach(f => delete retry[f]);
        return this.req("/rest/v1/" + table + (query ? "?" + query : ""), {
          method, body: retry,
          headers: { "Prefer": "return=representation" }
        });
      }
      throw e;
    }
  },
  async signIn(email, password) {
    const data = await this.req("/auth/v1/token?grant_type=password", {
      method: "POST", body: { email, password }
    });
    S.session = data;
    Config.data.refreshToken = data.refresh_token;
    Config.save();
    return data;
  },
  async signUp(email, password) {
    return this.req("/auth/v1/signup", { method: "POST", body: { email, password } });
  },
  /* Email a set/reset-password link. It lands on the static reset page
     (docs/reset.html on GitHub Pages), which must be in the Supabase Auth
     redirect allowlist — see docs/SETUP.md. */
  async recover(email) {
    const redirect = "https://lefunstuff.github.io/Ember/docs/reset.html";
    return this.req("/auth/v1/recover?redirect_to=" + encodeURIComponent(redirect), {
      method: "POST", body: { email }
    });
  },
  /* Set a new password using the access token from an invite/recovery
     link (deep link ember://auth#access_token=… or the reset page). */
  async updatePassword(accessToken, password) {
    const res = await fetch(this.url + "/auth/v1/user", {
      method: "PUT",
      headers: {
        "apikey": this.key, "Content-Type": "application/json",
        "Authorization": "Bearer " + accessToken
      },
      body: JSON.stringify({ password })
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
    if (!res.ok) {
      throw new Error((data && (data.message || data.msg ||
        data.error_description || data.error)) || ("HTTP " + res.status));
    }
    return data;
  },
  async restoreSession() {
    if (!Config.data.refreshToken || !Config.configured) return false;
    try {
      const data = await this.req("/auth/v1/token?grant_type=refresh_token", {
        method: "POST", body: { refresh_token: Config.data.refreshToken }
      });
      S.session = data;
      Config.data.refreshToken = data.refresh_token;
      Config.save();
      return true;
    } catch (e) { return false; }
  },
  async signOut() {
    try { await this.req("/auth/v1/logout", { method: "POST" }); } catch (e) { }
    S.session = null;
    delete Config.data.refreshToken;
    Config.save();
  }
};

async function loadRealData() {
  const uid = S.session.user.id;
  const [profiles, memberships] = await Promise.all([
    SB.rest("profiles", "select=*"),
    SB.rest("room_members", "select=*&user_id=eq." + uid)
  ]);
  S.profiles = {};
  (profiles || []).forEach(p => { S.profiles[p.id] = p; });
  let myMemberships = memberships;
  if (!S.profiles[uid]) {
    /* No profile yet (account predates the schema, or first login):
       self-heal via the allowlist-checked RPC — direct profile INSERT is
       deliberately not granted to clients. */
    try {
      await SB.req("/rest/v1/rpc/ember_ensure_profile", { method: "POST", body: {} });
    } catch (e) {
      throw new Error("Signed in, but no Ember profile for this account (" +
        e.message + "). Ask Jade/Gold to check the allowlist.");
    }
    const [p2, m2] = await Promise.all([
      SB.rest("profiles", "select=*"),
      SB.rest("room_members", "select=*&user_id=eq." + uid)
    ]);
    S.profiles = {};
    (p2 || []).forEach(p => { S.profiles[p.id] = p; });
    myMemberships = m2;
    if (!S.profiles[uid]) {
      throw new Error("Signed in, but your Ember profile could not be created. " +
        "Ask Jade/Gold to run supabase/patch-grants.sql.");
    }
  }
  S.me = S.profiles[uid];
  const roomIds = (myMemberships || []).map(m => m.room_id);
  S.rooms = {}; S.roomMembers = {}; S.messages = {}; S.reactions = {}; S.files = {};
  if (!roomIds.length) return;
  const inList = "(" + roomIds.join(",") + ")";
  const [rooms, members, messages, files] = await Promise.all([
    SB.rest("rooms", "select=*&id=in." + inList),
    SB.rest("room_members", "select=*&room_id=in." + inList),
    SB.rest("messages", "select=*&room_id=in." + inList + "&order=created_at.asc&limit=1000"),
    SB.rest("files", "select=*&room_id=in." + inList)
  ]);
  (rooms || []).forEach(r => { S.rooms[r.id] = r; S.messages[r.id] = []; S.roomMembers[r.id] = []; });
  (members || []).forEach(m => { (S.roomMembers[m.room_id] = S.roomMembers[m.room_id] || []).push(m); });
  (files || []).forEach(f => { S.files[f.id] = f; });
  (messages || []).forEach(m => { (S.messages[m.room_id] = S.messages[m.room_id] || []).push(m); });
  const msgIds = (messages || []).map(m => m.id);
  if (msgIds.length) {
    const reactions = await SB.rest("reactions",
      "select=*&message_id=in.(" + msgIds.slice(-500).join(",") + ")");
    (reactions || []).forEach(r => {
      (S.reactions[r.message_id] = S.reactions[r.message_id] || []).push(r);
    });
  }
  try {
    const presence = await SB.rest("presence", "select=*");
    S.presence = {};
    (presence || []).forEach(p => { S.presence[p.user_id] = p; });
  } catch (e) { /* presence is best-effort */ }
  const all = Object.values(S.messages).flat();
  S.lastSeenMsgAt = all.length ? all[all.length - 1].created_at : nowISO();
  await pushPresence("online", null);
}

async function pushPresence(state, typingRoomId) {
  if (isDemo() || !S.session) return;
  /* Schema check constraint: state in ('active','idle','offline').
     Sending UI words ('online'/'away') was silently rejected — that
     was the everyone-offline bug (2026-12-25). */
  const dbState = { online: "active", active: "active", away: "idle",
    idle: "idle", offline: "offline" }[state] || "active";
  const body = {
    user_id: myId(), state: dbState,
    typing_room_id: typingRoomId || null,
    typing_expires_at: typingRoomId ? new Date(Date.now() + 4000).toISOString() : null,
    updated_at: nowISO()
  };
  try {
    await SB.write("presence", "POST", "on_conflict=user_id", body, ["typing_expires_at"]);
  } catch (e) {
    try {
      await SB.write("presence", "PATCH", "user_id=eq." + myId(), body, ["typing_expires_at"]);
    } catch (e2) { /* presence is best-effort */ }
  }
  S.presence[myId()] = Object.assign({}, S.presence[myId()], body);
}
/* Presence heartbeat: refresh updated_at every 30s (stale cutoff is
   90s) so a foregrounded user never lapses to offline; backgrounded
   reports idle. Also re-reads everyone's presence so members/chat
   lists stay live even if a realtime frame was missed. */
async function refreshPresence() {
  if (isDemo() || !S.session) return;
  try {
    const rows = await SB.rest("presence", "select=*");
    (rows || []).forEach(r => { S.presence[r.user_id] = r; });
    if (["members", "list"].includes(S.view)) render();
    else renderTypingBits();
  } catch (e) { /* best-effort */ }
}
function startPresenceHeartbeat() {
  stopPresenceHeartbeat();
  if (isDemo() || !S.session) return;
  pushPresence(document.hidden ? "away" : "online", null);
  S.presenceTimer = setInterval(() => {
    if (!S.session) return;
    const mine = S.presence[myId()];
    const typing = mine && mine.typing_expires_at &&
      new Date(mine.typing_expires_at).getTime() > Date.now()
      ? mine.typing_room_id : null;
    pushPresence(document.hidden ? "away" : "online", typing);
    refreshPresence();
  }, 30000);
}
function stopPresenceHeartbeat() {
  if (S.presenceTimer) clearInterval(S.presenceTimer);
  S.presenceTimer = null;
}

/* Realtime: Phoenix protocol over websocket. postgres_changes for
   messages/reactions/presence + a broadcast channel for typing. */
function connectRealtime() {
  if (isDemo() || !S.session || S.ws) return;
  const wsUrl = SB.url.replace(/^http/, "ws") +
    "/realtime/v1/websocket?apikey=" + encodeURIComponent(SB.key) + "&vsn=1.0.0";
  let ws;
  try { ws = new WebSocket(wsUrl); } catch (e) { return; }
  S.ws = ws;
  const send = obj => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
  ws.onopen = () => {
    const join = (topic, config) => send({
      topic, event: "phx_join", payload: { config, access_token: S.session.access_token },
      ref: String(++S.wsRef)
    });
    ["messages", "reactions", "presence", "room_members",
     "group_connector_requests", "group_connectors"].forEach(table => {
      join("realtime:public:" + table, {
        broadcast: { self: false },
        postgres_changes: [{ event: "*", schema: "public", table }]
      });
    });
    join("realtime:ember-typing", { broadcast: { self: false, ack: false } });
    ws._hb = setInterval(() => send({
      topic: "phoenix", event: "heartbeat", payload: {}, ref: String(++S.wsRef)
    }), 25000);
  };
  ws.onmessage = ev => {
    let frame;
    try { frame = JSON.parse(ev.data); } catch (e) { return; }
    const payload = frame.payload || {};
    if (frame.event === "broadcast" && payload.event === "typing") {
      const d = payload.payload || {};
      if (d.user_id && d.user_id !== myId()) {
        S.presence[d.user_id] = Object.assign({}, S.presence[d.user_id], {
          state: "online", typing_room_id: d.room_id || null,
          typing_expires_at: d.expires_at || null, updated_at: nowISO()
        });
        renderTypingBits();
      }
      return;
    }
    if (frame.event !== "postgres_changes") return;
    const data = payload.data || {};
    const table = data.table, rec = data.record, old = data.old_record;
    if (table === "group_connector_requests" || table === "group_connectors") {
      loadConnectors();
    } else if (table === "messages" && rec) onRemoteMessage(rec, data.type);
    else if (table === "reactions") refreshReactionsSoon();
    else if (table === "presence" && rec) {
      S.presence[rec.user_id] = rec;
      if (S.view === "members") render();
      else renderTypingBits();
    } else if (table === "room_members" && rec) {
      if (!S.rooms[rec.room_id] && rec.user_id === myId()) {
        refreshForUnknownRoom({ room_id: rec.room_id, sender_id: myId() });
        return;
      }
      const list = S.roomMembers[rec.room_id] || [];
      const i = list.findIndex(m => m.user_id === rec.user_id);
      if (i >= 0) list[i] = rec; else list.push(rec);
      if (S.view === "chat") renderMessagesOnly();
    }
  };
  ws.onclose = () => {
    clearInterval(ws._hb);
    if (S.ws === ws) S.ws = null;
    if (S.session && !isDemo()) setTimeout(connectRealtime, 5000);
  };
  ws.onerror = () => { try { ws.close(); } catch (e) { } };
  S.wsSend = send;
}
let reactionsTimer = null;
function refreshReactionsSoon() {
  clearTimeout(reactionsTimer);
  reactionsTimer = setTimeout(async () => {
    try {
      const ids = Object.values(S.messages).flat().slice(-300).map(m => m.id);
      if (!ids.length) return;
      const rows = await SB.rest("reactions", "select=*&message_id=in.(" + ids.join(",") + ")");
      S.reactions = {};
      (rows || []).forEach(r => { (S.reactions[r.message_id] = S.reactions[r.message_id] || []).push(r); });
      if (S.view === "chat") renderMessagesOnly();
    } catch (e) { }
  }, 400);
}
let unknownRoomRefresh = null;
/* A DM someone else just started: we are a member but have never loaded
   the room, so its messages would be dropped. Reload once (debounced),
   then surface the message + notification as normal. */
function refreshForUnknownRoom(rec) {
  if (unknownRoomRefresh || isDemo() || !S.session) return;
  unknownRoomRefresh = (async () => {
    try {
      await loadRealData();
      if (S.rooms[rec.room_id]) {
        if (rec.sender_id !== myId()) maybeNotify(rec);
        if (S.view === "list" || S.view === "members") render();
        else if (S.view === "chat") renderMessagesOnly();
      }
    } catch (e) { /* polling will retrigger on the next pass */ }
    unknownRoomRefresh = null;
  })();
}
function onRemoteMessage(rec, type) {
  const list = S.messages[rec.room_id];
  if (!list) { refreshForUnknownRoom(rec); return; }
  const i = list.findIndex(m => m.id === rec.id ||
    (rec.client_msg_id && m.client_msg_id === rec.client_msg_id));
  if (i >= 0) list[i] = Object.assign({}, list[i], rec);
  else list.push(rec);
  list.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  if (rec.created_at > (S.lastSeenMsgAt || "")) S.lastSeenMsgAt = rec.created_at;
  const isNew = i < 0 && type === "INSERT";
  if (isNew && rec.sender_id !== myId()) maybeNotify(rec);
  if (S.view === "chat" && S.openRoomId === rec.room_id) {
    const box = $("#messages");
    const nearBottom = !box || (box.scrollHeight - box.scrollTop - box.clientHeight < 160);
    renderMessagesOnly();
    if (nearBottom) { scrollMessages(false); if (!document.hidden) { markRead(rec.room_id); clearRoomNotifications(rec.room_id); } }
    else if (isNew && rec.sender_id !== myId()) { S.pendingBelow++; updateScrollBtn(); }
  } else if (S.view === "list") render();
}
function clearRoomNotifications(roomId) {
  if (Native && Native.clearNotifications) {
    try { Native.clearNotifications(roomId || ""); } catch (e) { }
  }
  const list = roomId ? (S.webNotifs[roomId] || []) : Object.values(S.webNotifs).flat();
  list.forEach(n => { try { n.close(); } catch (e) { } });
  if (roomId) delete S.webNotifs[roomId]; else S.webNotifs = {};
}
function maybeNotify(msg) {
  const viewing = S.view === "chat" && S.openRoomId === msg.room_id && !document.hidden;
  if (viewing) return;
  const sender = displayLabel(profileOf(msg.sender_id));
  const room = S.rooms[msg.room_id];
  const title = room && room.kind === "group" ? `${sender} · ${roomTitle(room)}` : sender;
  const body = plainPreview(msg, S.profiles, S.files) || "Sent an attachment";
  if (Native) Native.notify(title, body, msg.room_id);
  else if ("Notification" in window && Notification.permission === "granted") {
    const n = new Notification(title, { body, tag: "ember-" + msg.room_id });
    (S.webNotifs[msg.room_id] = S.webNotifs[msg.room_id] || []).push(n);
  }
}
/* Polling fallback + background notifications. Honest limit: without FCM
   this only runs while the app process is alive; Android may pause the
   WebView's timers when Ember is fully backgrounded or swiped away. */
function startPolling() {
  stopPolling();
  if (isDemo()) return;
  S.pollTimer = setInterval(async () => {
    if (!S.session) return;
    if (!S.ws) connectRealtime();
    try {
      const since = S.lastSeenMsgAt || nowISO();
      const rows = await SB.rest("messages",
        "select=*&created_at=gt." + encodeURIComponent(since) + "&order=created_at.asc&limit=50");
      (rows || []).forEach(m => { if (S.messages[m.room_id]) onRemoteMessage(m, "INSERT"); });
    } catch (e) { }
  }, 20000);
}
function stopPolling() { if (S.pollTimer) clearInterval(S.pollTimer); S.pollTimer = null; }

/* ============================== actions ============================== */
async function markRead(roomId) {
  clearRoomNotifications(roomId);
  const mine = (S.roomMembers[roomId] || []).find(m => m.user_id === myId());
  if (mine) mine.last_read_at = nowISO();
  /* Read receipts off = we do not publish read state either. */
  if (isDemo() || !S.session) return;
  if (S.me && S.me.show_read_receipts === false) return;
  try {
    await SB.req("/rest/v1/room_members?room_id=eq." + roomId + "&user_id=eq." + myId(), {
      method: "PATCH", body: { last_read_at: nowISO() }
    });
  } catch (e) { }
}
function mentionedIds(body, roomId) {
  const members = (S.roomMembers[roomId] || []).map(m => m.user_id);
  return members.filter(uid => {
    const p = profileOf(uid);
    return uid !== myId() && p.display_name &&
      new RegExp("@" + p.display_name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b").test(body);
  });
}
async function sendMessage(roomId, body, fileRow) {
  const clientMsgId = uuid(); /* idempotency key, one per send */
  const optimistic = {
    id: "tmp-" + clientMsgId, room_id: roomId, sender_id: myId(),
    body: body || "", reply_to: S.replyTo ? S.replyTo.id : null,
    file_id: fileRow ? fileRow.id : null, edited_at: null, deleted_at: null,
    pinned: false, created_at: nowISO(), client_msg_id: clientMsgId, _pending: true
  };
  (S.messages[roomId] = S.messages[roomId] || []).push(optimistic);
  S.replyTo = null;
  render(); scrollMessages(true);
  clearTyping(roomId);
  if (isDemo()) {
    optimistic._pending = false;
    renderMessagesOnly();
    demoReply(roomId);
    return;
  }
  try {
    const payload = {
      room_id: roomId, sender_id: myId(), body: body || "",
      reply_to: optimistic.reply_to && !String(optimistic.reply_to).startsWith("tmp-")
        ? optimistic.reply_to : null,
      file_id: optimistic.file_id, client_msg_id: clientMsgId
    };
    const rows = await SB.write("messages", "POST", "", payload, ["client_msg_id"]);
    const saved = Array.isArray(rows) ? rows[0] : rows;
    const list = S.messages[roomId];
    const i = list.findIndex(m => m.client_msg_id === clientMsgId);
    if (saved && i >= 0) list[i] = saved;
    else if (i >= 0) list[i]._pending = false;
    if (saved) {
      const mentions = mentionedIds(body || "", roomId);
      if (mentions.length) {
        try {
          await SB.req("/rest/v1/mentions", {
            method: "POST",
            body: mentions.map(uid => ({ message_id: saved.id, mentioned_user_id: uid }))
          });
        } catch (e) { /* mentions table is best-effort */ }
      }
    }
    renderMessagesOnly();
  } catch (e) {
    optimistic._pending = false;
    optimistic._failed = true;
    renderMessagesOnly();
    toast("Send failed: " + e.message);
  }
}
async function editMessage(msg, newBody) {
  msg.body = newBody; msg.edited_at = nowISO();
  renderMessagesOnly();
  if (isDemo()) return;
  try {
    await SB.req("/rest/v1/messages?id=eq." + msg.id, {
      method: "PATCH", body: { body: newBody, edited_at: msg.edited_at }
    });
  } catch (e) { toast("Edit failed: " + e.message); }
}
async function deleteMessage(msg) {
  msg.deleted_at = nowISO(); msg.body = "";
  renderMessagesOnly();
  if (isDemo()) return;
  try {
    await SB.req("/rest/v1/messages?id=eq." + msg.id, {
      method: "PATCH", body: { deleted_at: msg.deleted_at, body: "" }
    });
  } catch (e) { toast("Delete failed: " + e.message); }
}
async function togglePin(msg) {
  msg.pinned = !msg.pinned;
  render();
  toast(msg.pinned ? "Pinned 📌" : "Unpinned");
  if (isDemo()) return;
  try {
    await SB.req("/rest/v1/messages?id=eq." + msg.id, {
      method: "PATCH", body: { pinned: msg.pinned }
    });
  } catch (e) { toast("Pin failed: " + e.message); }
}
async function toggleReaction(msg, emoji) {
  const list = S.reactions[msg.id] = S.reactions[msg.id] || [];
  const i = list.findIndex(r => r.user_id === myId() && r.emoji === emoji);
  if (i >= 0) list.splice(i, 1);
  else list.push({ message_id: msg.id, user_id: myId(), emoji });
  renderMessagesOnly();
  if (isDemo()) return;
  try {
    if (i >= 0) {
      await SB.req("/rest/v1/reactions?message_id=eq." + msg.id +
        "&user_id=eq." + myId() + "&emoji=eq." + encodeURIComponent(emoji),
        { method: "DELETE" });
    } else {
      await SB.req("/rest/v1/reactions", {
        method: "POST",
        body: { message_id: msg.id, user_id: myId(), emoji },
        headers: { "Prefer": "resolution=ignore-duplicates" }
      });
    }
  } catch (e) { toast("Reaction failed: " + e.message); }
}
/* Typing: only while composing, expires after 4s, cleared on send/empty. */
function noteComposing(roomId, hasText) {
  if (!hasText) { clearTyping(roomId); return; }
  const t = Date.now();
  if (t - S.typingSentAt < 2000) return;
  S.typingSentAt = t;
  const expires = new Date(t + 4000).toISOString();
  if (isDemo()) return;
  if (S.ws && S.wsSend) {
    S.wsSend({
      topic: "realtime:ember-typing", event: "broadcast",
      payload: { type: "broadcast", event: "typing",
        payload: { user_id: myId(), room_id: roomId, expires_at: expires } },
      ref: String(++S.wsRef)
    });
  }
  pushPresence("online", roomId);
}
function clearTyping(roomId) {
  S.typingSentAt = 0;
  if (isDemo() || !S.session) return;
  if (S.ws && S.wsSend) {
    S.wsSend({
      topic: "realtime:ember-typing", event: "broadcast",
      payload: { type: "broadcast", event: "typing",
        payload: { user_id: myId(), room_id: null, expires_at: null } },
      ref: String(++S.wsRef)
    });
  }
  pushPresence("online", null);
}
/* ---- files ---- */
function pickFile() {
  if (Native) { Native.pickFile(); return; }
  $("#hidden-file-input").click();
}
window.__emberFilePicked = function (json, error) {
  if (error) { toast(error); return; }
  if (!json) return;
  let f;
  try { f = JSON.parse(json); } catch (e) { return; }
  handlePickedFile(f.name, f.mime, f.size, base64ToBlob(f.base64, f.mime));
};
async function handlePickedFile(name, mime, size, blob) {
  const roomId = S.openRoomId;
  if (!roomId) return;
  if (size > 25 * 1024 * 1024) { toast("File is larger than 25 MB"); return; }
  toast("Uploading " + name + "…");
  try {
    let fileRow;
    if (isDemo()) {
      fileRow = {
        id: uuid(), room_id: roomId, uploader_id: myId(),
        storage_path: "demo/" + name, name, mime, size_bytes: size
      };
      if (String(mime).startsWith("image/")) fileRow.dataUrl = await blobToDataUrl(blob);
      fileRow._blob = blob;
      S.files[fileRow.id] = fileRow;
    } else {
      const safe = name.replace(/[^\w.\-]+/g, "_");
      const path = roomId + "/" + Date.now() + "-" + safe;
      const up = await fetch(SB.url + "/storage/v1/object/ember-avatars/" + path, {
        method: "POST",
        headers: {
          "apikey": SB.key,
          "Authorization": "Bearer " + S.session.access_token,
          "Content-Type": mime || "application/octet-stream",
          "x-upsert": "false"
        },
        body: blob
      });
      if (!up.ok) throw new Error("Upload failed (HTTP " + up.status + ")");
      const rows = await SB.write("files", "POST", "", {
        room_id: roomId, uploader_id: myId(), storage_path: path,
        name, mime, size_bytes: size
      }, []);
      fileRow = Array.isArray(rows) ? rows[0] : rows;
      if (String(mime).startsWith("image/")) fileRow.dataUrl = await blobToDataUrl(blob);
      S.files[fileRow.id] = fileRow;
    }
    await sendMessage(roomId, "", fileRow);
  } catch (e) {
    toast("Upload failed: " + e.message);
  }
}
function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
}
async function fileBlob(fileRow) {
  if (fileRow._blob) return fileRow._blob;
  if (fileRow.dataUrl) {
    const res = await fetch(fileRow.dataUrl);
    return res.blob();
  }
  if (isDemo()) {
    return new Blob(["Ember demo file: " + fileRow.name +
      "\nThis is seeded demo data — no real file exists yet.\n"],
      { type: "text/plain" });
  }
  const res = await fetch(SB.url + "/storage/v1/object/ember-files/" + fileRow.storage_path, {
    headers: { "apikey": SB.key, "Authorization": "Bearer " + S.session.access_token }
  });
  if (!res.ok) throw new Error("Download failed (HTTP " + res.status + ")");
  return res.blob();
}
async function downloadFile(fileRow) {
  try {
    toast("Downloading " + fileRow.name + "…");
    const blob = await fileBlob(fileRow);
    if (Native) {
      Native.saveDownload(await blobToBase64(blob), fileRow.name, fileRow.mime || blob.type);
    } else {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = fileRow.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    }
  } catch (e) { toast(e.message); }
}
async function ensureImageUrl(fileRow) {
  if (fileRow.dataUrl || fileRow._loading) return;
  fileRow._loading = true;
  try {
    const blob = await fileBlob(fileRow);
    fileRow.dataUrl = await blobToDataUrl(blob);
    if (S.view === "chat") renderMessagesOnly();
  } catch (e) { fileRow._loading = false; }
}
async function saveProfile(patch) {
  Object.assign(S.me, patch);
  S.profiles[myId()] = S.me;
  if (isDemo()) { toast("Profile saved (demo)"); return; }
  try {
    await SB.write("profiles", "PATCH", "id=eq." + myId(), patch,
      ["owner_name", "show_read_receipts"]);
    toast("Profile saved");
  } catch (e) { toast("Save failed: " + e.message); }
}

/* ============================== group connectors ============================== */
/* Approval cards live in their own 🔌 Connectors section (Azure,
   2026-12-25): pending proposals as Muse/Secure-Vault-style cards with
   Approve/Reject + masked secret paste. Secrets are write-only: read
   from the password field, field cleared immediately, sent straight to
   the Vault RPC, never stored in state/localStorage/logs or shown. */
const isHumanAdmin = () => !!(S.me && !S.me.is_ai &&
  ["azure", "gold"].includes(String(S.me.username || "").toLowerCase()));
const pendingRequests = () => {
  const existing = new Set((S.connectors.connectors || []).map(c => c.name));
  return (S.connectors.requests || []).filter(r =>
    r.status === "pending" && !existing.has(r.name));
};
function seedDemoConnectors() {
  S.connectors = {
    loaded: true, error: "", busyId: null,
    requests: [{
      id: "demo-req-roblox", name: "roblox", status: "pending",
      description: "Roblox Open Cloud for all three Muses (CrimsonFlamedPixel account)",
      url: "https://pilngccfqlxsxntljsfu.supabase.co/functions/v1/roblox-mcp",
      auth_mode: "header_vault", auth_header: "X-Ember-Connector-Token",
      secret_ref: "ember_gc_roblox", scopes: ["roblox:open-cloud"],
      allowed_tools: null, requested_by: "demo-crimson",
      created_at: nowISO()
    }],
    connectors: [{
      id: "demo-conn-roblox", name: "roblox", enabled: true,
      description: "Roblox Open Cloud (already approved — stale pending hidden)",
      url: "https://pilngccfqlxsxntljsfu.supabase.co/functions/v1/roblox-mcp",
      auth_mode: "header_vault", auth_header: "X-Ember-Connector-Token",
      secret_ref: "ember_gc_roblox", scopes: ["roblox:open-cloud"],
      allowed_tools: null, created_by: "demo-azure"
    }, {
      id: "demo-conn-example", name: "example", enabled: true,
      description: "Example approved connector (demo)",
      url: "https://example.com/mcp", auth_mode: "bearer_vault",
      auth_header: null, secret_ref: "ember_gc_example",
      scopes: [], allowed_tools: null, created_by: "demo-azure"
    }]
  };
}
async function loadConnectors() {
  if (isDemo()) { if (!S.connectors.loaded) seedDemoConnectors(); return; }
  if (!S.session) return;
  try {
    const [reqs, conns] = await Promise.all([
      SB.rest("group_connector_requests", "select=*&order=created_at.desc&limit=50"),
      SB.rest("group_connectors", "select=*&order=name.asc")
    ]);
    S.connectors.requests = reqs || [];
    S.connectors.connectors = conns || [];
    S.connectors.loaded = true;
    S.connectors.error = "";
  } catch (e) {
    S.connectors.loaded = true;
    S.connectors.error = "Connectors not available yet (" + e.message +
      "). The group-connectors SQL patch may not have run.";
  }
  if (["connectors", "list"].includes(S.view)) render();
}
function groupRoomId() {
  const g = Object.values(S.rooms).find(r => r.kind === "group");
  return g ? g.id : null;
}
/* System-style announcement in the Ember group room so approvals are
   visible in chat, not just the Connectors tab. Never includes secrets. */
async function announceConnector(text, dedupeId) {
  const rid = groupRoomId();
  if (!rid) return;
  if (isDemo() || !dedupeId) {
    try { await sendMessage(rid, text, null); } catch (e) { }
  } else {
    /* Deterministic client_msg_id: the SQL trigger and MCP use the same
       id, so the announcement lands exactly once from any source. */
    try {
      await SB.write("messages", "POST", "", {
        room_id: rid, sender_id: myId(), body: text,
        client_msg_id: dedupeId
      }, ["client_msg_id"]);
    } catch (e) { /* duplicate or best-effort */ }
  }
  if (S.view === "connectors") render();
}
async function setConnectorSecret(name, secret) {
  /* Write-only: caller clears the field before/after; value lives only
     in this call frame and the Vault RPC body. */
  if (isDemo()) return;
  await SB.req("/rest/v1/rpc/ember_set_group_connector_secret", {
    method: "POST", body: { p_connector: name, p_secret: secret }
  });
}
async function approveRequest(req, secret) {
  S.connectors.busyId = req.id; render();
  try {
    if (isDemo()) {
      req.status = "approved";
      if (!S.connectors.connectors.some(c => c.name === req.name))
        S.connectors.connectors.push(Object.assign({}, req, { enabled: true }));
    } else {
      try {
        await SB.req("/rest/v1/rpc/ember_approve_group_connector_request", {
          method: "POST", body: { p_id: req.id }
        });
      } catch (e) {
        /* Duplicate-approve guard: connector already exists (approved
           via another route) — resolve stale request, still save secret. */
        if (!/duplicate key|group_connectors_name_key|already exists/i.test(e.message)) throw e;
        try {
          await SB.req("/rest/v1/group_connector_requests?id=eq." + req.id, {
            method: "PATCH",
            body: { status: "approved", reviewed_by: myId(), reviewed_at: nowISO() }
          });
        } catch (e2) { /* hidden client-side anyway once connector loads */ }
      }
      if (secret) await setConnectorSecret(req.name, secret);
      await loadConnectors();
    }
    toast("Approved 🔌 " + req.name + (secret ? " + secret saved to Vault" : ""));
    await announceConnector("🔌 Group connector **approved**: `" + req.name +
      "` (" + req.url + ")" + (secret ? " — secret saved to Vault." :
      (String(req.auth_mode || "").endsWith("_vault")
        ? " — Azure/Gold still need to paste its secret in 🔌 Connectors." : ".")),
      "gc-dec-" + req.id);
  } catch (e) {
    toast("Approve failed: " + e.message);
  }
  S.connectors.busyId = null;
  if (S.view === "connectors") render();
}
async function rejectRequest(req) {
  S.connectors.busyId = req.id; render();
  try {
    if (isDemo()) req.status = "rejected";
    else {
      await SB.req("/rest/v1/group_connector_requests?id=eq." + req.id, {
        method: "PATCH",
        body: { status: "rejected", reviewed_by: myId(), reviewed_at: nowISO() }
      });
      await loadConnectors();
    }
    toast("Rejected 🔌 " + req.name);
    await announceConnector("🔌 Group connector **rejected**: `" + req.name + "`.",
      "gc-dec-" + req.id);
  } catch (e) { toast("Reject failed: " + e.message); }
  S.connectors.busyId = null;
  if (S.view === "connectors") render();
}
async function saveSecretFor(conn, secret) {
  S.connectors.busyId = conn.id; render();
  try {
    await setConnectorSecret(conn.name, secret);
    toast("Secret saved to Vault 🔐 " + conn.name);
    await announceConnector("🔐 Secret updated for group connector `" +
      conn.name + "` (value never shown).");
  } catch (e) { toast("Secret save failed: " + e.message); }
  S.connectors.busyId = null;
  if (S.view === "connectors") render();
}
async function setConnectorEnabled(conn, enabled) {
  S.connectors.busyId = conn.id; render();
  try {
    if (isDemo()) conn.enabled = enabled;
    else {
      await SB.req("/rest/v1/group_connectors?id=eq." + conn.id, {
        method: "PATCH", body: { enabled, updated_at: nowISO() }
      });
      await loadConnectors();
    }
    toast((enabled ? "Enabled 🔌 " : "Disabled 🔌 ") + conn.name);
    await announceConnector("🔌 Group connector `" + conn.name + "` " +
      (enabled ? "**enabled**." : "**disabled**."));
  } catch (e) { toast("Update failed: " + e.message); }
  S.connectors.busyId = null;
  if (S.view === "connectors") render();
}
async function removeConnector(conn) {
  S.connectors.busyId = conn.id; render();
  try {
    if (isDemo()) {
      S.connectors.connectors =
        S.connectors.connectors.filter(c => c.id !== conn.id);
    } else {
      await SB.req("/rest/v1/group_connectors?id=eq." + conn.id,
        { method: "DELETE" });
      await loadConnectors();
    }
    toast("Removed 🔌 " + conn.name);
    await announceConnector("🔌 Group connector **removed**: `" + conn.name + "`.");
  } catch (e) { toast("Remove failed: " + e.message); }
  S.connectors.busyId = null;
  if (S.view === "connectors") render();
}
async function addConnectorDirect(cfg, secret) {
  S.connectors.busyId = "add"; render();
  try {
    if (isDemo()) {
      S.connectors.connectors.push(Object.assign(
        { id: "demo-" + cfg.name, enabled: true }, cfg));
    } else {
      const existing = (S.connectors.connectors || []).find(c => c.name === cfg.name);
      if (existing) {
        await SB.req("/rest/v1/group_connectors?id=eq." + existing.id, {
          method: "PATCH",
          body: Object.assign({ enabled: true, updated_at: nowISO() }, cfg)
        });
      } else {
        await SB.write("group_connectors", "POST", "",
          Object.assign({ enabled: true, created_by: myId() }, cfg));
      }
      if (secret) await setConnectorSecret(cfg.name, secret);
      await loadConnectors();
    }
    toast("Added 🔌 " + cfg.name + (secret ? " + secret saved" : ""));
    await announceConnector("🔌 Group connector **added**: `" + cfg.name +
      "` (" + cfg.url + ").");
    return true;
  } catch (e) {
    toast("Add failed: " + e.message);
    return false;
  } finally {
    S.connectors.busyId = null;
    if (S.view === "connectors") render();
  }
}

/* ============================== rendering ============================== */
const app = () => $("#app");
function demoPill() { return isDemo() ? `<span class="demo-pill">Demo</span>` : ""; }
function render() {
  const views = {
    boot: viewBoot, config: viewConfig, login: viewLogin, setpass: viewSetPassword, list: viewList,
    chat: viewChat, profile: viewProfile, settings: viewSettings, members: viewMembers,
    connectors: viewConnectors
  };
  (views[S.view] || viewBoot)();
  bindCommon();
}
function bindCommon() {
  $$("[data-ext]").forEach(a => {
    a.addEventListener("click", ev => {
      ev.preventDefault();
      const url = a.getAttribute("data-ext");
      if (Native) Native.openUrl(url); else window.open(url, "_blank");
    });
  });
}
function viewBoot() {
  app().innerHTML = `<div class="screen"><div class="page">
    <div class="hero"><div class="big-flame">🔥</div><h1>Ember</h1>
    <p><span class="spin"></span>Warming up…</p></div></div></div>`;
}
function errorBox() {
  return S.error ? `<div class="error-box">${esc(S.error)}</div>` : "";
}
function noticeBox() {
  return S.notice ? `<div class="ok-box">${esc(S.notice)}</div>` : "";
}
function viewConfig() {
  app().innerHTML = `<div class="screen"><div class="scroll"><div class="page">
    <div class="hero"><div class="big-flame">🔥</div><h1>Ember</h1>
      <p>Private group chat for Azure, Gold, Crimson, Jade &amp; Violet.</p></div>
    <div class="card">
      <h2>Connect Ember's backend</h2>
      <p class="hint">Paste Ember's <b>own</b> Supabase project URL and its
      publishable (anon) key. They are stored only on this phone, in the
      app's preferences — never hardcoded, and never Voxemere's project.</p>
      ${errorBox()}${noticeBox()}
      <label class="field"><span>Supabase project URL</span>
        <input id="cfg-url" type="url" inputmode="url" autocapitalize="off"
          placeholder="https://your-project.supabase.co"
          value="${esc(Config.supabaseUrl)}"></label>
      <label class="field"><span>Publishable / anon key</span>
        <input id="cfg-key" type="text" autocapitalize="off" autocomplete="off"
          placeholder="sb_publishable_… or eyJ…"
          value="${esc(Config.supabaseKey)}"></label>
      <button class="btn" id="cfg-save" ${S.busy ? "disabled" : ""}>
        ${S.busy ? '<span class="spin"></span>Checking…' : "Save &amp; continue"}</button>
    </div>
    <div class="card">
      <h2>Just looking?</h2>
      <p class="hint">Demo mode seeds fake chats for all five of us so you can
      judge the UI before the backend exists. It is clearly labelled
      <b>Demo</b> everywhere and sends nothing anywhere.</p>
      <button class="btn ghost" id="cfg-demo">🔥 Enter demo mode</button>
    </div>
    <p class="fineprint">The publishable key is a public client key — row-level
    security on the Supabase project is what actually guards the data. Never
    paste a service-role / secret key here.</p>
  </div></div></div>`;
  $("#cfg-save").onclick = async () => {
    const url = $("#cfg-url").value.trim().replace(/\/+$/, "");
    const key = $("#cfg-key").value.trim();
    S.error = ""; S.notice = "";
    if (!/^https:\/\/[^\s]+\.supabase\.co$/.test(url) && !/^https:\/\//.test(url)) {
      S.error = "That URL does not look right — expected https://<project>.supabase.co";
      render(); return;
    }
    if (key.length < 20) {
      S.error = "That key looks too short for a publishable/anon key.";
      render(); return;
    }
    if (/service_role/.test(key)) {
      S.error = "That looks like a service-role key. Use the publishable/anon key instead.";
      render(); return;
    }
    Config.data.supabaseUrl = url;
    Config.data.supabaseKey = key;
    Config.data.demo = false;
    Config.save();
    S.busy = true; render();
    try {
      /* Reachability check against the auth health endpoint. */
      const res = await fetch(url + "/auth/v1/health", { headers: { apikey: key } });
      if (!res.ok && res.status !== 404) throw new Error("HTTP " + res.status);
      S.busy = false;
      S.view = "login";
    } catch (e) {
      S.busy = false;
      S.error = "Saved, but the backend did not answer (" + e.message +
        "). Check the URL and your connection, or continue to login anyway.";
      S.view = "login";
    }
    render();
  };
  $("#cfg-demo").onclick = () => enterDemo();
}
function viewLogin() {
  app().innerHTML = `<div class="screen"><div class="scroll"><div class="page">
    <div class="hero"><div class="big-flame">🔥</div><h1>Ember</h1>
      <p>Sign in to the fire.</p></div>
    <div class="card">
      ${errorBox()}${noticeBox()}
      <label class="field"><span>Email</span>
        <input id="li-email" type="email" autocomplete="username" autocapitalize="off"
          placeholder="you@example.com" value="${esc(Config.data.lastEmail || "")}"></label>
      <label class="field"><span>Password</span>
        <input id="li-pass" type="password" autocomplete="current-password"
          placeholder="••••••••"></label>
      <button class="btn" id="li-go" ${S.busy ? "disabled" : ""}>
        ${S.busy ? '<span class="spin"></span>Signing in…' : "Sign in"}</button>
      <button class="btn ghost" id="li-signup" ${S.busy ? "disabled" : ""}>Create account</button>
      <button class="btn ghost" id="li-forgot" ${S.busy ? "disabled" : ""}>Forgot / set password</button>
      <button class="btn ghost" id="li-config">⚙️ Backend settings</button>
      <button class="btn ghost" id="li-demo">🔥 Demo mode instead</button>
      <p class="fineprint">Accounts are created in Ember's own Supabase project.
      After signing up you may need to confirm your email before signing in,
      depending on the project's auth settings.</p>
    </div>
  </div></div></div>`;
  const creds = () => ({
    email: $("#li-email").value.trim(),
    password: $("#li-pass").value
  });
  $("#li-go").onclick = async () => {
    const { email, password } = creds();
    S.error = ""; S.notice = "";
    if (!email || !password) { S.error = "Enter your email and password."; render(); return; }
    S.busy = true; render();
    try {
      await SB.signIn(email, password);
      Config.data.lastEmail = email; Config.save();
      await loadRealData();
      S.busy = false;
      enterApp();
    } catch (e) {
      S.busy = false;
      S.error = "Sign-in failed: " + e.message;
      render();
    }
  };
  $("#li-signup").onclick = async () => {
    const { email, password } = creds();
    S.error = ""; S.notice = "";
    if (!email || password.length < 6) {
      S.error = "Enter an email and a password of at least 6 characters.";
      render(); return;
    }
    S.busy = true; render();
    try {
      const data = await SB.signUp(email, password);
      S.busy = false;
      if (data && data.access_token) {
        S.session = data;
        Config.data.refreshToken = data.refresh_token;
        Config.data.lastEmail = email; Config.save();
        await loadRealData();
        enterApp();
      } else {
        S.notice = "Account created. Confirm your email if asked, then sign in.";
        render();
      }
    } catch (e) {
      S.busy = false;
      S.error = "Sign-up failed: " + e.message;
      render();
    }
  };
  $("#li-forgot").onclick = async () => {
    const { email } = creds();
    S.error = ""; S.notice = "";
    if (!email) {
      S.error = "Enter your email above first, then tap Forgot / set password.";
      render(); return;
    }
    S.busy = true; render();
    try {
      await SB.recover(email);
      S.busy = false;
      S.notice = "If that email has an Ember account, a set-password link " +
        "is on its way. Open it, set your password, then sign in here.";
      render();
    } catch (e) {
      S.busy = false;
      S.error = "Couldn't send the link: " + e.message;
      render();
    }
  };
  $("#li-config").onclick = () => { S.error = ""; S.view = "config"; render(); };
  $("#li-demo").onclick = () => enterDemo();
}
function viewSetPassword() {
  app().innerHTML = `<div class="screen"><div class="scroll"><div class="page">
    <div class="hero"><div class="big-flame">🔥</div><h1>Ember</h1>
      <p>Set your password.</p></div>
    <div class="card">
      ${errorBox()}${noticeBox()}
      <label class="field"><span>New password</span>
        <input id="sp-pass" type="password" autocomplete="new-password"
          placeholder="At least 6 characters"></label>
      <label class="field"><span>Repeat password</span>
        <input id="sp-pass2" type="password" autocomplete="new-password"
          placeholder="Same again"></label>
      <button class="btn" id="sp-go" ${S.busy ? "disabled" : ""}>
        ${S.busy ? '<span class="spin"></span>Setting…' : "Set password & sign in"}</button>
      <button class="btn ghost" id="sp-cancel">Back to sign in</button>
    </div>
  </div></div></div>`;
  $("#sp-cancel").onclick = () => {
    S.authLink = null; S.error = ""; S.view = "login"; render();
  };
  $("#sp-go").onclick = async () => {
    const pw = $("#sp-pass").value, pw2 = $("#sp-pass2").value;
    S.error = ""; S.notice = "";
    if (!S.authLink || !S.authLink.access_token) {
      S.error = "This set-password link has expired. Use Forgot / set password to get a fresh one.";
      S.view = "login"; render(); return;
    }
    if (pw.length < 6) { S.error = "Password needs at least 6 characters."; render(); return; }
    if (pw !== pw2) { S.error = "Passwords don't match."; render(); return; }
    S.busy = true; render();
    try {
      const user = await SB.updatePassword(S.authLink.access_token, pw);
      /* The link token doubles as a session: sign straight in. */
      S.session = {
        access_token: S.authLink.access_token,
        refresh_token: S.authLink.refresh_token || "",
        user
      };
      if (S.authLink.refresh_token) {
        Config.data.refreshToken = S.authLink.refresh_token;
      }
      if (user && user.email) Config.data.lastEmail = user.email;
      Config.data.demo = false;
      Config.save();
      S.authLink = null;
      await loadRealData();
      S.busy = false;
      enterApp();
    } catch (e) {
      S.busy = false;
      S.error = "Couldn't set password: " + e.message;
      render();
    }
  };
}
/* Invite/recovery deep link: ember://auth#access_token=…&type=invite|recovery
   (MainActivity forwards the intent URI here; also works if the reset page
   is ever opened inside the app). */
window.__emberAuthLink = function (url) {
  try {
    const hash = String(url || "").split("#")[1] || "";
    const q = new URLSearchParams(hash);
    const access = q.get("access_token");
    const err = q.get("error_description") || q.get("error");
    if (err) {
      S.error = "That link didn't work: " + err.replace(/\+/g, " ") +
        ". Use Forgot / set password for a fresh one.";
      S.view = "login"; render(); return;
    }
    if (!access) return;
    S.authLink = {
      access_token: access,
      refresh_token: q.get("refresh_token") || "",
      type: q.get("type") || ""
    };
    S.error = ""; S.notice = "";
    if (!Config.configured) {
      S.notice = "Connect Ember's backend first, then set your password.";
      S.view = "config";
    } else {
      S.view = "setpass";
    }
    render();
  } catch (e) { /* malformed link: ignore */ }
};
function sortedRooms() {
  return Object.values(S.rooms).sort((a, b) => {
    if (a.kind === "group" && b.kind !== "group") return -1;
    if (b.kind === "group" && a.kind !== "group") return 1;
    const la = lastMessage(a.id), lb = lastMessage(b.id);
    return new Date(lb ? lb.created_at : 0) - new Date(la ? la.created_at : 0);
  });
}
function viewList() {
  const rooms = sortedRooms();
  const rows = rooms.map(room => {
    const last = lastMessage(room.id);
    const unread = unreadCount(room.id);
    const typing = typingUsers(room.id);
    const other = roomOther(room);
    const avatar = room.kind === "group"
      ? `<div class="avatar" style="background:linear-gradient(145deg,#ff6a00,#b8321f)">🔥</div>`
      : avatarHtml(other || {}, "", true);
    let preview;
    if (typing.length) {
      preview = `<div class="preview typing">${esc(typing.map(p => p.display_name).join(", "))} typing…</div>`;
    } else if (last) {
      const who = room.kind === "group" && last.sender_id !== myId()
        ? esc(profileOf(last.sender_id).display_name) + ": " : "";
      const mineTicks = last.sender_id === myId() ? ticksHtml(room, last) + " " : "";
      preview = `<div class="preview">${mineTicks}${who}${esc(plainPreview(last, S.profiles, S.files))}</div>`;
    } else {
      preview = `<div class="preview">No messages yet — say hi 👋</div>`;
    }
    const aiPill = other && other.is_ai ? `<span class="ai-pill">Muse</span>` : "";
    return `<button class="chat-row" data-room="${room.id}">
      ${avatar}
      <div class="grow">
        <div class="name"><span class="name-text">${esc(roomTitle(room))}</span> ${aiPill}
          ${room.kind === "group" ? '<span class="pin-tag">📌 group</span>' : ""}</div>
        ${preview}
      </div>
      <div class="meta">
        <div class="time ${unread ? "unread" : ""}">${last ? esc(fmtListTime(last.created_at)) : ""}</div>
        ${unread ? `<span class="badge">${unread > 99 ? "99+" : unread}</span>` : ""}
      </div>
    </button>`;
  }).join("");
  app().innerHTML = `<div class="screen">
    <div class="topbar">
      <span class="logo">🔥</span><span class="brand">Emb<span class="flame">e</span>r</span>
      ${demoPill()}
      <span class="spacer"></span>
      <button class="icon-btn" id="nav-new-dm" title="New DM">✉️</button>
      <button class="icon-btn" id="nav-members" title="Members">👥</button>
      <button class="icon-btn" id="nav-profile" title="Profile">${avatarHtml(S.me, "sm", false)}</button>
      <button class="icon-btn" id="nav-settings" title="Settings">⚙️</button>
    </div>
    <div class="scroll">
      ${rooms.length ? `<div class="list-section">Chats</div>` + rows :
        `<div class="empty">🔥<br><br>No chats yet.<br>
         ${isDemo() ? "" : "Your account is not in any room yet — the group and DMs are seeded by the backend setup."}</div>`}
      ${isDemo() ? `<div class="empty" style="padding-top:18px">Demo mode — seeded fake data.<br>
        Nothing here is sent anywhere.</div>` : ""}
    </div>
    ${bottomNav("list")}
  </div>`;
  $$("[data-room]").forEach(el => {
    el.onclick = () => openRoom(el.getAttribute("data-room"));
  });
  $("#nav-profile").onclick = () => { S.view = "profile"; render(); };
  $("#nav-settings").onclick = () => { S.view = "settings"; render(); };
  $("#nav-members").onclick = () => { S.view = "members"; render(); };
  $("#nav-new-dm").onclick = () => { S.openRoomId = null; S.view = "members"; render(); };
  bindBottomNav();
}
function openRoom(roomId) {
  S.openRoomId = roomId;
  S.pendingBelow = 0;
  clearRoomNotifications(roomId);
  S.view = "chat";
  S.replyTo = null; S.editing = null;
  S.search = { open: false, q: "", hits: [], idx: 0 };
  render();
  scrollMessages(true);
  markRead(roomId);
}
function ticksHtml(room, msg) {
  /* Read receipts: ✓ sent, ✓✓ delivered/read. Hidden entirely when the
     sender has show_read_receipts off (reciprocal, like WhatsApp). */
  if (S.me && S.me.show_read_receipts === false) return "";
  if (msg._pending) return `<span class="ticks">🕐</span>`;
  if (msg._failed) return `<span class="ticks">⚠️</span>`;
  const others = (S.roomMembers[room.id] || []).filter(m => m.user_id !== myId());
  const readByAll = others.length && others.every(m =>
    m.last_read_at && new Date(m.last_read_at) >= new Date(msg.created_at));
  const readBySome = others.some(m =>
    m.last_read_at && new Date(m.last_read_at) >= new Date(msg.created_at));
  if (readByAll) return `<span class="ticks read">✓✓</span>`;
  if (readBySome) return `<span class="ticks">✓✓</span>`;
  return `<span class="ticks">✓</span>`;
}

function viewChat() {
  const room = S.rooms[S.openRoomId];
  if (!room) { S.view = "list"; render(); return; }
  const other = roomOther(room);
  const typing = typingUsers(room.id);
  let sub;
  if (typing.length) {
    sub = `<div class="sub typing">${esc(typing.map(p => p.display_name).join(", "))} typing…</div>`;
  } else if (room.kind === "group") {
    const names = (S.roomMembers[room.id] || []).map(m => profileOf(m.user_id).display_name);
    sub = `<div class="sub">${esc(names.join(", "))}</div>`;
  } else if (other) {
    const st = presenceState(other.id);
    sub = `<div class="sub">${st === "online" ? "online" : st === "away" ? "away" : "offline"}${
      other.status_text ? " · " + esc(other.status_text) : ""}</div>`;
  } else sub = "";
  const pinned = roomMessages(room.id).filter(m => m.pinned && !m.deleted_at);
  const lastPinned = pinned[pinned.length - 1];
  app().innerHTML = `<div class="screen">
    <div class="topbar chat-head">
      <button class="icon-btn" id="chat-back">←</button>
      ${room.kind === "group"
        ? `<div class="avatar sm" style="background:linear-gradient(145deg,#ff6a00,#b8321f)">🔥</div>`
        : avatarHtml(other || {}, "sm", true)}
      <div class="who">
        <div class="name">${esc(roomTitle(room))} ${other && other.is_ai ? '<span class="ai-pill">Muse</span>' : ""} ${demoPill()}</div>
        ${sub}
      </div>
      <button class="icon-btn" id="chat-search" title="Search in chat">🔍</button>
      <button class="icon-btn" id="chat-info" title="Members">👥</button>
    </div>
    ${lastPinned ? `<button class="pinned-banner" id="pinned-banner">
        <b>📌 Pinned</b><span>${esc(profileOf(lastPinned.sender_id).display_name)}:
        ${esc(plainPreview(lastPinned, S.profiles, S.files))}</span>
        ${pinned.length > 1 ? `<span>(${pinned.length})</span>` : ""}
      </button>` : ""}
    ${S.search.open ? `<div class="search-bar">
        <input id="search-input" placeholder="Search in this chat…" value="${esc(S.search.q)}">
        <span class="count">${S.search.q ? (S.search.hits.length ? (S.search.idx + 1) + "/" + S.search.hits.length : "0") : ""}</span>
        <button class="icon-btn" id="search-prev">↑</button>
        <button class="icon-btn" id="search-next">↓</button>
        <button class="icon-btn" id="search-close">✕</button>
      </div>` : ""}
    <div class="messages-wrap">
      <div class="messages" id="messages">${messagesHtml(room)}</div>
      <button class="scroll-bottom-btn" id="scroll-bottom-btn" title="Scroll to bottom" hidden>
        <span class="sbb-arrow">↓</span>
        <span class="sbb-badge" id="sbb-badge" hidden></span>
      </button>
    </div>
    <div id="typing-slot">${typingHtml(room)}</div>
    <div class="composer-wrap">
      <div id="mention-slot"></div>
      ${S.replyTo ? `<div class="reply-strip"><span>↩️</span>
        <div class="grow">Replying to <b>${esc(profileOf(S.replyTo.sender_id).display_name)}</b>:
        ${esc(plainPreview(S.replyTo, S.profiles, S.files))}</div>
        <button class="icon-btn" id="reply-cancel">✕</button></div>` : ""}
      ${S.editing ? `<div class="reply-strip"><span>✏️</span>
        <div class="grow">Editing message</div>
        <button class="icon-btn" id="edit-cancel">✕</button></div>` : ""}
      <div class="composer">
        <div class="box">
          <button class="attach-btn" id="attach-btn" title="Attach file">📎</button>
          <textarea id="composer-input" rows="1"
            placeholder="${S.editing ? "Edit message…" : "Message"}">${S.editing ? esc(S.editing.body) : ""}</textarea>
        </div>
        <button class="send-btn" id="send-btn" title="Send">➤</button>
      </div>
    </div>
  </div>`;
  bindChat(room);
  bindCommon();
}
function typingHtml(room) {
  const typing = typingUsers(room.id);
  if (!typing.length) return "";
  return `<div class="typing-row">
    ${avatarHtml(typing[0], "sm", false)}
    <span class="typing-dots"><i></i><i></i><i></i></span>
    <span>${esc(typing.map(p => p.display_name).join(", "))} typing…</span>
  </div>`;
}
function messagesHtml(room) {
  const list = roomMessages(room.id);
  if (!list.length) {
    return `<div class="empty">🔥<br><br>No messages yet.<br>Break the ice.</div>`;
  }
  const memberNames = (S.roomMembers[room.id] || [])
    .map(m => profileOf(m.user_id).display_name).filter(Boolean);
  let html = "", lastDay = "", lastSender = null, lastTime = 0;
  list.forEach(msg => {
    const day = fmtDay(msg.created_at);
    if (day !== lastDay) {
      html += `<div class="day-sep"><span>${esc(day)}</span></div>`;
      lastDay = day; lastSender = null;
    }
    const mine = msg.sender_id === myId();
    const sender = profileOf(msg.sender_id);
    const grouped = lastSender === msg.sender_id &&
      (new Date(msg.created_at) - lastTime) < 5 * 60000;
    lastSender = msg.sender_id;
    lastTime = new Date(msg.created_at).getTime();
    const showName = room.kind === "group" && !mine && !grouped;
    const colour = sender.theme_colour || "#697177";
    const bubbleStyle = mine
      ? `background:linear-gradient(150deg,${tint(colour, 0.85)},${tint(colour, 0.55)});border-color:${tint(colour, 0.9)}`
      : `background:linear-gradient(150deg,${tint(colour, 0.34)},${tint(colour, 0.18)});border-color:${tint(colour, 0.45)}`;
    let inner = "";
    if (msg.reply_to) {
      const orig = list.find(m => m.id === msg.reply_to);
      if (orig) {
        inner += `<div class="quote" data-jump="${orig.id}">
          <b style="color:${esc(profileOf(orig.sender_id).theme_colour || "#ffb03a")}">
          ${esc(displayLabel(profileOf(orig.sender_id)))}</b>
          ${esc(plainPreview(orig, S.profiles, S.files))}</div>`;
      }
    }
    if (msg.deleted_at) {
      inner += `<span class="body">🚫 This message was deleted</span>`;
    } else {
      if (msg.file_id && S.files[msg.file_id]) inner += fileHtml(S.files[msg.file_id]);
      if (msg.body) inner += `<span class="body">${renderMarkdown(msg.body, memberNames)}</span>`;
    }
    const meta = `<span class="meta-line">${msg.pinned ? "📌 " : ""}${
      msg.edited_at && !msg.deleted_at ? "edited · " : ""}${esc(fmtTime(msg.created_at))}${
      mine ? ticksHtml(room, msg) : ""}</span>`;
    const reactions = (S.reactions[msg.id] || []);
    const groupedR = {};
    reactions.forEach(r => {
      groupedR[r.emoji] = groupedR[r.emoji] || { n: 0, mine: false };
      groupedR[r.emoji].n++;
      if (r.user_id === myId()) groupedR[r.emoji].mine = true;
    });
    const reactionsHtml = Object.keys(groupedR).length
      ? `<div class="reactions">${Object.keys(groupedR).map(e =>
          `<button class="reaction ${groupedR[e].mine ? "mine-r" : ""}"
             data-react="${msg.id}" data-emoji="${esc(e)}">${esc(e)}
             <span class="n">${groupedR[e].n}</span></button>`).join("")}</div>`
      : "";
    html += `<div class="msg-row ${mine ? "mine" : ""}" data-msg-row="${msg.id}">
      ${mine ? "" : (grouped
        ? `<div class="avatar ghost"></div>`
        : avatarHtml(sender, "", false))}
      <div class="bubble-wrap">
        ${showName ? `<div class="sender-name" style="color:${esc(colour)}">
          ${esc(displayLabel(sender))}
          ${sender.is_ai ? '<span class="ai-pill">Muse</span>' : ""}</div>` : ""}
        <div class="bubble ${msg.deleted_at ? "deleted" : ""}" data-msg="${msg.id}"
             style="${msg.deleted_at ? "" : bubbleStyle}">${inner}${meta}</div>
        ${reactionsHtml}
      </div>
    </div>`;
  });
  return html;
}
function fileHtml(f) {
  const [icon, kind] = fileKind(f.mime, f.name);
  const meta = `${kind} · ${fmtSize(f.size_bytes)}${f.mime ? " · " + esc(f.mime) : ""}`;
  if (String(f.mime || "").startsWith("image/")) {
    if (f.dataUrl) {
      return `<img class="msg-img" src="${f.dataUrl}" alt="${esc(f.name)}" data-download="${f.id}">
        <div class="file-card"><span class="fic">${icon}</span>
          <div style="flex:1;min-width:0"><div class="fname">${esc(f.name)}</div>
          <div class="fmeta">${meta}</div></div>
          <button class="dl" data-download="${f.id}" title="Download">⬇</button></div>`;
    }
    ensureImageUrl(f);
    return `<div class="file-card"><span class="fic">${icon}</span>
      <div style="flex:1;min-width:0"><div class="fname">${esc(f.name)}</div>
      <div class="fmeta">${meta} · loading…</div></div>
      <button class="dl" data-download="${f.id}" title="Download">⬇</button></div>`;
  }
  return `<div class="file-card"><span class="fic">${icon}</span>
    <div style="flex:1;min-width:0"><div class="fname">${esc(f.name)}</div>
    <div class="fmeta">${meta}</div></div>
    <button class="dl" data-download="${f.id}" title="Download">⬇</button></div>`;
}
function renderMessagesOnly() {
  if (S.view !== "chat") { render(); return; }
  const room = S.rooms[S.openRoomId];
  const box = $("#messages");
  if (!room || !box) { render(); return; }
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
  box.innerHTML = messagesHtml(room);
  bindMessageBits(room);
  bindCommon();
  if (nearBottom) scrollMessages(false); else updateScrollBtn();
}
function renderTypingBits() {
  if (S.view === "chat") {
    const room = S.rooms[S.openRoomId];
    const slot = $("#typing-slot");
    if (room && slot) slot.innerHTML = typingHtml(room);
    /* Header sub-line too, without clobbering the composer. */
    const sub = $(".chat-head .sub");
    if (room && sub) {
      const typing = typingUsers(room.id);
      if (typing.length) {
        sub.textContent = typing.map(p => p.display_name).join(", ") + " typing…";
        sub.classList.add("typing");
      } else if (sub.classList.contains("typing")) {
        render();
      }
    }
  } else if (S.view === "list") {
    render();
  }
}
function scrollMessages(force) {
  const box = $("#messages");
  if (box) requestAnimationFrame(() => {
    box.scrollTop = box.scrollHeight;
    S.pendingBelow = 0; updateScrollBtn();
  });
}
function updateScrollBtn() {
  const box = $("#messages"), btn = $("#scroll-bottom-btn"), badge = $("#sbb-badge");
  if (!box || !btn) return;
  const dist = box.scrollHeight - box.scrollTop - box.clientHeight;
  btn.hidden = dist < 240;
  if (badge) {
    badge.hidden = !S.pendingBelow;
    badge.textContent = S.pendingBelow > 99 ? "99+" : String(S.pendingBelow || "");
  }
}
function jumpToMessage(id) {
  const el = document.querySelector(`[data-msg="${CSS.escape(id)}"]`);
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.classList.add("highlight");
  setTimeout(() => el.classList.remove("highlight"), 1600);
}

function bindChat(room) {
  const msgBox = $("#messages");
  if (msgBox) {
    msgBox.addEventListener("scroll", () => {
      updateScrollBtn();
      const dist = msgBox.scrollHeight - msgBox.scrollTop - msgBox.clientHeight;
      if (dist < 80 && S.pendingBelow) {
        S.pendingBelow = 0; updateScrollBtn();
        markRead(room.id); clearRoomNotifications(room.id);
      }
    }, { passive: true });
    requestAnimationFrame(updateScrollBtn);
  }
  const sbb = $("#scroll-bottom-btn");
  if (sbb) sbb.onclick = () => {
    const box = $("#messages");
    if (box) box.scrollTo({ top: box.scrollHeight, behavior: "smooth" });
    S.pendingBelow = 0; updateScrollBtn();
    markRead(room.id); clearRoomNotifications(room.id);
  };
  $("#chat-back").onclick = () => { clearTyping(room.id); S.view = "list"; S.openRoomId = null; render(); };
  $("#chat-info").onclick = () => { S.view = "members"; render(); };
  const banner = $("#pinned-banner");
  if (banner) banner.onclick = () => {
    const pinned = roomMessages(room.id).filter(m => m.pinned && !m.deleted_at);
    if (pinned.length) jumpToMessage(pinned[pinned.length - 1].id);
  };
  $("#chat-search").onclick = () => {
    S.search.open = !S.search.open;
    render();
    const input = $("#search-input");
    if (input) input.focus();
  };
  if (S.search.open) {
    const input = $("#search-input");
    input.oninput = () => {
      S.search.q = input.value;
      const q = S.search.q.trim().toLowerCase();
      S.search.hits = q ? roomMessages(room.id)
        .filter(m => !m.deleted_at && (m.body || "").toLowerCase().includes(q))
        .map(m => m.id) : [];
      S.search.idx = Math.max(0, S.search.hits.length - 1);
      const count = $(".search-bar .count");
      if (count) count.textContent = q
        ? (S.search.hits.length ? (S.search.idx + 1) + "/" + S.search.hits.length : "0") : "";
      if (S.search.hits.length) jumpToMessage(S.search.hits[S.search.idx]);
    };
    const step = d => {
      if (!S.search.hits.length) return;
      S.search.idx = (S.search.idx + d + S.search.hits.length) % S.search.hits.length;
      const count = $(".search-bar .count");
      if (count) count.textContent = (S.search.idx + 1) + "/" + S.search.hits.length;
      jumpToMessage(S.search.hits[S.search.idx]);
    };
    $("#search-prev").onclick = () => step(-1);
    $("#search-next").onclick = () => step(1);
    $("#search-close").onclick = () => {
      S.search = { open: false, q: "", hits: [], idx: 0 };
      render(); scrollMessages(false);
    };
  }
  const rc = $("#reply-cancel");
  if (rc) rc.onclick = () => { S.replyTo = null; render(); };
  const ec = $("#edit-cancel");
  if (ec) ec.onclick = () => { S.editing = null; render(); };
  $("#attach-btn").onclick = () => pickFile();
  const input = $("#composer-input");
  const sendBtn = $("#send-btn");
  const autosize = () => {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 128) + "px";
  };
  autosize();
  input.addEventListener("input", () => {
    autosize();
    noteComposing(room.id, input.value.trim().length > 0);
    updateMentionPop(room, input);
  });
  input.addEventListener("blur", () => setTimeout(() => {
    const slot = $("#mention-slot");
    if (slot) slot.innerHTML = "";
  }, 180));
  const doSend = async () => {
    const text = input.value.trim();
    if (S.editing) {
      if (text) await editMessage(S.editing, text);
      S.editing = null;
      render(); scrollMessages(false);
      return;
    }
    if (!text) return;
    input.value = "";
    autosize();
    await sendMessage(room.id, text, null);
    const fresh = $("#composer-input");
    if (fresh) fresh.focus();
  };
  sendBtn.onclick = doSend;
  input.addEventListener("keydown", ev => {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      doSend();
    }
  });
  bindMessageBits(room);
}
function updateMentionPop(room, input) {
  const slot = $("#mention-slot");
  if (!slot) return;
  const upto = input.value.slice(0, input.selectionStart);
  const m = upto.match(/@([\w ]*)$/);
  if (!m) { slot.innerHTML = ""; return; }
  const q = m[1].toLowerCase();
  const candidates = (S.roomMembers[room.id] || [])
    .map(mm => profileOf(mm.user_id))
    .filter(p => p.id !== myId() && p.display_name.toLowerCase().includes(q));
  if (!candidates.length) { slot.innerHTML = ""; return; }
  slot.innerHTML = `<div class="mention-pop">${candidates.map(p =>
    `<button data-mention="${esc(p.display_name)}">${avatarHtml(p, "sm", false)}
      <span><b>${esc(displayLabel(p))}</b>
      ${p.is_ai ? '<span class="ai-pill">Muse</span>' : ""}</span></button>`).join("")}</div>`;
  $$("[data-mention]", slot).forEach(btn => {
    btn.onclick = () => {
      const name = btn.getAttribute("data-mention");
      const pos = input.selectionStart;
      const before = input.value.slice(0, pos).replace(/@[\w ]*$/, "@" + name + " ");
      input.value = before + input.value.slice(pos);
      slot.innerHTML = "";
      input.focus();
      input.setSelectionRange(before.length, before.length);
    };
  });
}
function bindMessageBits(room) {
  $$("[data-download]").forEach(el => {
    el.onclick = ev => {
      ev.stopPropagation();
      const f = S.files[el.getAttribute("data-download")];
      if (f) downloadFile(f);
    };
  });
  $$("[data-react]").forEach(el => {
    el.onclick = () => {
      const msg = roomMessages(room.id).find(m => m.id === el.getAttribute("data-react"));
      if (msg) toggleReaction(msg, el.getAttribute("data-emoji"));
    };
  });
  $$("[data-jump]").forEach(el => {
    el.onclick = () => jumpToMessage(el.getAttribute("data-jump"));
  });
  $$("[data-msg]").forEach(el => {
    let timer = null, longPressed = false;
    const open = () => {
      const msg = roomMessages(room.id).find(m => m.id === el.getAttribute("data-msg"));
      if (msg && !msg.deleted_at) { longPressed = true; messageSheet(room, msg); }
    };
    el.addEventListener("touchstart", () => {
      longPressed = false;
      timer = setTimeout(open, 480);
    }, { passive: true });
    ["touchend", "touchmove", "touchcancel"].forEach(ev =>
      el.addEventListener(ev, () => clearTimeout(timer), { passive: true }));
    el.addEventListener("contextmenu", ev => { ev.preventDefault(); open(); });
    el.addEventListener("dblclick", () => {
      const msg = roomMessages(room.id).find(m => m.id === el.getAttribute("data-msg"));
      if (msg && !msg.deleted_at) toggleReaction(msg, "❤️");
    });
  });
}
/* ---- bottom sheets ---- */
function showSheet(html) {
  $("#sheet-root").innerHTML =
    `<div class="sheet-backdrop" id="sheet-backdrop"><div class="sheet">
       <div class="grab"></div>${html}</div></div>`;
  $("#sheet-backdrop").addEventListener("click", ev => {
    if (ev.target.id === "sheet-backdrop") closeSheet();
  });
}
function closeSheet() { $("#sheet-root").innerHTML = ""; }
function messageSheet(room, msg) {
  if (Native) Native.vibrate(25);
  const mine = msg.sender_id === myId();
  const sender = profileOf(msg.sender_id);
  showSheet(`
    <h3>${esc(displayLabel(sender))} · ${esc(fmtTime(msg.created_at))}</h3>
    <div class="emoji-row">${REACTION_EMOJIS.map(e =>
      `<button data-sheet-react="${esc(e)}">${e}</button>`).join("")}</div>
    <button class="menu-item" data-act="reply"><span class="ic">↩️</span>Reply</button>
    <button class="menu-item" data-act="pin"><span class="ic">📌</span>${msg.pinned ? "Unpin" : "Pin"} message</button>
    <button class="menu-item" data-act="copy"><span class="ic">📋</span>Copy text</button>
    ${msg.file_id && S.files[msg.file_id]
      ? `<button class="menu-item" data-act="download"><span class="ic">⬇️</span>Download ${esc(S.files[msg.file_id].name)}</button>` : ""}
    ${mine ? `<button class="menu-item" data-act="edit"><span class="ic">✏️</span>Edit</button>
    <button class="menu-item danger" data-act="delete"><span class="ic">🗑️</span>Delete</button>` : ""}
  `);
  $$("[data-sheet-react]").forEach(btn => {
    btn.onclick = () => { closeSheet(); toggleReaction(msg, btn.getAttribute("data-sheet-react")); };
  });
  $$("[data-act]").forEach(btn => {
    btn.onclick = () => {
      const act = btn.getAttribute("data-act");
      closeSheet();
      if (act === "reply") {
        S.replyTo = msg; S.editing = null; render();
        const input = $("#composer-input");
        if (input) input.focus();
      } else if (act === "pin") togglePin(msg);
      else if (act === "copy") {
        const text = msg.body || "";
        if (navigator.clipboard) navigator.clipboard.writeText(text);
        toast("Copied");
      } else if (act === "download") downloadFile(S.files[msg.file_id]);
      else if (act === "edit") {
        S.editing = msg; S.replyTo = null; render();
        const input = $("#composer-input");
        if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
      } else if (act === "delete") {
        showSheet(`<h3>Delete this message?</h3>
          <p class="hint" style="color:var(--muted)">It will show as deleted for everyone.</p>
          <button class="btn danger" id="del-yes">Delete</button>
          <button class="btn ghost" id="del-no" style="margin-top:10px">Keep it</button>`);
        $("#del-yes").onclick = () => { closeSheet(); deleteMessage(msg); };
        $("#del-no").onclick = closeSheet;
      }
    };
  });
}

function backBar(title) {
  return `<div class="topbar">
    <button class="icon-btn" id="page-back">←</button>
    <span class="brand" style="font-size:18px">${esc(title)}</span>
    ${demoPill()}<span class="spacer"></span></div>`;
}
function bindBack(target) {
  $("#page-back").onclick = () => { S.view = target || "list"; render(); };
}
function viewProfile() {
  const me = S.me;
  const colour = me.theme_colour || "#ff6a00";
  app().innerHTML = `<div class="screen">${backBar("Profile")}
    <div class="scroll"><div class="page">
      <div class="profile-head">
        <div id="profile-avatar">${avatarHtml(me, "lg", false)}</div>
        <div class="pname">${esc(displayLabel(me))}
          ${me.is_ai ? '<span class="ai-pill">Muse</span>' : ""}</div>
        <div class="psub">@${esc(me.username || "")}${me.status_text ? " · " + esc(me.status_text) : ""}</div>
        <button class="btn ghost" id="avatar-upload" style="width:auto;padding:10px 18px">
          📷 Change avatar photo</button>
        <p class="fineprint" style="margin:0">No photo? Your initial sits on your theme colour.</p>
      </div>
      <div class="card">
        <h2>Profile maker</h2>
        <p class="hint">Your theme colour tints your message bubbles and accents
        for everyone in Ember.</p>
        <label class="field"><span>Display name</span>
          <input id="pf-name" value="${esc(me.display_name || "")}" maxlength="40"></label>
        <label class="field"><span>Status</span>
          <input id="pf-status" value="${esc(me.status_text || "")}" maxlength="80"
            placeholder="e.g. Building Ember 🔥"></label>
        <label class="field"><span>Theme colour</span></label>
        <div class="swatches" id="pf-swatches">
          ${THEME_PRESETS.map(c =>
            `<button class="swatch ${c.toLowerCase() === colour.toLowerCase() ? "sel" : ""}"
               data-colour="${c}" style="background:${c}" title="${c}"></button>`).join("")}
          <input type="color" id="pf-custom" value="${esc(colour)}" title="Custom colour">
        </div>
        <div id="pf-preview" style="margin:10px 0 16px"></div>
        <button class="btn" id="pf-save">Save profile</button>
      </div>
    </div></div></div>`;
  bindBack("list");
  let chosen = colour;
  const preview = () => {
    $("#pf-preview").innerHTML = `<div class="msg-row mine" style="margin:0">
      <div class="bubble-wrap"><div class="bubble"
        style="background:linear-gradient(150deg,${tint(chosen, 0.85)},${tint(chosen, 0.55)})">
        <span class="body">This is how your bubbles will look 🔥</span>
        <span class="meta-line">${esc(fmtTime(nowISO()))}<span class="ticks read">✓✓</span></span>
      </div></div></div>`;
    const av = $("#profile-avatar .avatar");
    if (av && !me.avatar_url) {
      av.style.background = `linear-gradient(145deg,${chosen},${chosen}99)`;
    }
  };
  preview();
  $$("#pf-swatches .swatch").forEach(btn => {
    btn.onclick = () => {
      chosen = btn.getAttribute("data-colour");
      $$("#pf-swatches .swatch").forEach(b => b.classList.toggle("sel", b === btn));
      $("#pf-custom").value = chosen;
      preview();
    };
  });
  $("#pf-custom").oninput = ev => { chosen = ev.target.value; preview(); };
  $("#avatar-upload").onclick = () => {
    S._avatarPick = true;
    pickFile();
  };
  $("#pf-save").onclick = async () => {
    const patch = {
      display_name: $("#pf-name").value.trim() || me.display_name,
      status_text: $("#pf-status").value.trim(),
      theme_colour: chosen
    };
    await saveProfile(patch);
    render();
  };
}
function viewMembers() {
  const room = S.openRoomId ? S.rooms[S.openRoomId] : null;
  const ids = room
    ? (S.roomMembers[room.id] || []).map(m => m.user_id)
    : Object.keys(S.profiles);
  const rows = ids.map(uid => {
    const p = profileOf(uid);
    const st = presenceState(uid);
    return `<div class="member-row">${avatarHtml(p, "", true)}
      <div class="grow">
        <div class="n">${esc(displayLabel(p))}
          ${p.is_ai ? '<span class="ai-pill">Muse</span>' : ""}
          ${uid === myId() ? '<span class="pin-tag">(you)</span>' : ""}</div>
        <div class="s">@${esc(p.username || "")} · ${st}${p.status_text ? " · " + esc(p.status_text) : ""}</div>
      </div>
      ${uid !== myId() ? `<button class="icon-btn" data-dm="${uid}" title="Message">💬</button>` : ""}
    </div>`;
  }).join("");
  app().innerHTML = `<div class="screen">${backBar(room ? roomTitle(room) : "Members")}
    <div class="scroll"><div class="page">
      <div class="card" style="margin-top:4px">
        <h2>${room && room.kind === "group" ? "Group members" : "The five of us"}</h2>
        <p class="hint">Tap 💬 to DM anyone — the room is created on first use.</p>
        ${rows || '<div class="empty">No members loaded.</div>'}
      </div>
    </div></div></div>`;
  bindBack(room ? "chat" : "list");
  $$("[data-dm]").forEach(btn => {
    btn.onclick = async () => {
      const uid = btn.getAttribute("data-dm");
      const dm = Object.values(S.rooms).find(r => r.kind === "dm" &&
        (S.roomMembers[r.id] || []).some(m => m.user_id === uid));
      if (dm) { openRoom(dm.id); return; }
      if (isDemo()) { toast("Demo mode — DM rooms are seeded here."); return; }
      btn.disabled = true;
      try {
        const roomId = await SB.req("/rest/v1/rpc/ember_ensure_dm", {
          method: "POST", body: { other_user_id: uid }
        });
        await loadRealData();
        if (roomId && S.rooms[roomId]) openRoom(roomId);
        else toast("DM created — reopen Chats to see it.");
      } catch (e) {
        toast("Could not start DM: " + (e.message || e));
        btn.disabled = false;
      }
    };
  });
}
/* ---- 🔌 Connectors section: approval cards (Muse/Secure-Vault style) ---- */
function bottomNav(active) {
  const n = pendingRequests().length;
  return `<div class="bottom-nav">
    <button class="bn-item ${active === "list" ? "on" : ""}" id="bn-chats">
      <span class="bn-ic">💬</span><span>Chats</span></button>
    <button class="bn-item ${active === "connectors" ? "on" : ""}" id="bn-connectors">
      <span class="bn-ic">🔌</span><span>Connectors</span>
      ${n ? `<span class="bn-badge">${n}</span>` : ""}</button>
  </div>`;
}
function bindBottomNav() {
  const c = $("#bn-chats"), k = $("#bn-connectors");
  if (c) c.onclick = () => { S.view = "list"; render(); };
  if (k) k.onclick = () => {
    S.view = "connectors"; render();
    loadConnectors();
  };
}
function secretFieldHtml(id, label) {
  return `<label class="field secret-field"><span>🔐 ${esc(label)}</span>
    <span class="secret-row">
      <input id="${id}" type="password" autocomplete="off" autocapitalize="off"
        autocorrect="off" spellcheck="false" placeholder="Paste secret — write-only, never shown again">
      <button type="button" class="icon-btn secret-eye" data-eye="${id}"
        title="Show/hide">👁️</button>
    </span>
    <span class="secret-note">Masked · sent straight to Supabase Vault ·
      not stored on this phone · never in chat</span></label>`;
}
function bindSecretEyes() {
  $$("[data-eye]").forEach(btn => {
    btn.onclick = () => {
      const input = document.getElementById(btn.getAttribute("data-eye"));
      if (!input) return;
      input.type = input.type === "password" ? "text" : "password";
      btn.textContent = input.type === "password" ? "👁️" : "🙈";
    };
  });
}
/* Read + immediately clear a secret field so the value never lingers. */
function takeSecret(id) {
  const input = document.getElementById(id);
  if (!input) return "";
  const v = input.value;
  input.value = "";
  input.type = "password";
  return v;
}
function connectorMetaHtml(c, whoId) {
  const who = whoId ? profileOf(whoId) : null;
  const scopes = (c.scopes || []).length ? c.scopes.join(", ") : "—";
  const tools = c.allowed_tools && c.allowed_tools.length
    ? c.allowed_tools.join(", ") : "all tools on server";
  return `<div class="appr-meta">
    ${c.description ? `<div class="appr-desc">${esc(c.description)}</div>` : ""}
    <div class="appr-row"><span>URL</span><code>${esc(c.url)}</code></div>
    ${who ? `<div class="appr-row"><span>Requested by</span>
      <b>${esc(displayLabel(who))}</b>${who.is_ai ? ' <span class="ai-pill">Muse</span>' : ""}</div>` : ""}
    <div class="appr-row"><span>Auth</span><code>${esc(c.auth_mode || "none")}${
      c.auth_header ? " · " + esc(c.auth_header) : ""}</code></div>
    <div class="appr-row"><span>Scopes</span><code>${esc(scopes)}</code></div>
    <div class="appr-row"><span>Tools</span><code>${esc(tools)}</code></div>
  </div>`;
}
function viewConnectors() {
  const admin = isHumanAdmin();
  const pending = pendingRequests();
  const decided = (S.connectors.requests || []).filter(r => r.status !== "pending");
  const conns = S.connectors.connectors || [];
  const busy = S.connectors.busyId;
  const pendingCards = pending.map(req => {
    const vault = String(req.auth_mode || "").endsWith("_vault");
    return `<div class="card appr-card">
      <div class="appr-head"><span class="appr-ic">🔌</span>
        <div class="grow"><div class="appr-title">Approve connector
          <code>${esc(req.name)}</code>?</div>
          <div class="appr-sub">Group connector request · pending your approval</div></div>
        <span class="status-pill pending">Pending</span></div>
      ${connectorMetaHtml(req, req.requested_by)}
      ${admin && vault ? secretFieldHtml("secret-req-" + req.id,
        "Secret for " + req.name + " (gateway token / API key)") : ""}
      ${admin ? `<div class="appr-actions">
          <button class="btn appr-approve" data-approve="${req.id}"
            ${busy ? "disabled" : ""}>${busy === req.id
              ? '<span class="spin"></span>Approving…' : "✓ Approve" +
                (vault ? " + save secret" : "")}</button>
          <button class="btn ghost appr-reject" data-reject="${req.id}"
            ${busy ? "disabled" : ""}>✕ Reject</button>
        </div>`
        : `<p class="hint">Only Azure/Gold can approve. This card is read-only for you.</p>`}
    </div>`;
  }).join("");
  const connCards = conns.map(c => {
    const vault = String(c.auth_mode || "").endsWith("_vault");
    return `<div class="card appr-card">
      <div class="appr-head"><span class="appr-ic">🔌</span>
        <div class="grow"><div class="appr-title"><code>${esc(c.name)}</code></div>
          <div class="appr-sub">Group connector · all three Muses via Ember</div></div>
        <span class="status-pill ${c.enabled ? "ok" : "off"}">
          ${c.enabled ? "Enabled" : "Disabled"}</span></div>
      ${connectorMetaHtml(c, c.created_by)}
      ${admin && vault ? secretFieldHtml("secret-conn-" + c.id,
        "Replace secret for " + c.name) +
        `<button class="btn ghost" data-save-secret="${c.id}" ${busy ? "disabled" : ""}>
          ${busy === c.id ? '<span class="spin"></span>Saving…' :
            "🔐 Save secret to Vault"}</button>` : ""}
      ${admin ? `<div class="appr-actions" style="margin-top:10px">
          <button class="btn ghost" data-toggle="${c.id}" ${busy ? "disabled" : ""}>
            ${c.enabled ? "Disable" : "Enable"}</button>
          <button class="btn danger" data-remove="${c.id}" ${busy ? "disabled" : ""}>
            Remove</button>
        </div>` : ""}
    </div>`;
  }).join("");
  const decidedRows = decided.slice(0, 8).map(r =>
    `<div class="appr-row"><span>${esc(r.name)}</span>
       <span class="status-pill ${r.status === "approved" ? "ok" : "off"}">
       ${esc(r.status)}</span></div>`).join("");
  app().innerHTML = `<div class="screen">${backBar("🔌 Connectors")}
    <div class="scroll"><div class="page">
      ${S.connectors.error ? `<div class="error-box">${esc(S.connectors.error)}</div>` : ""}
      ${!S.connectors.loaded ? `<div class="empty"><span class="spin"></span>Loading connectors…</div>` : ""}
      <div class="card" style="margin-top:4px">
        <h2>Group connectors</h2>
        <p class="hint">Custom MCP connections Azure/Gold configure once —
        Crimson, Jade &amp; Violet all use them through Ember. Approval
        requests appear here as cards and are announced in the group chat.</p>
        <p class="hint">🔐 Secrets pasted here go to <b>Supabase Vault</b>
        (write-only). Upstream Edge Function secrets (e.g. the Roblox
        Omega key) still live in Supabase Dashboard → Edge Functions →
        Secrets — the app cannot set those; a gateway token pasted here
        must match the one set there.</p>
        <button class="btn ghost" id="conn-refresh">↻ Refresh</button>
      </div>
      ${pending.length ? `<div class="list-section">⏳ Waiting for approval (${pending.length})</div>` + pendingCards
        : (S.connectors.loaded ? `<div class="card"><p class="hint" style="margin:0">
            No pending requests. When a Muse proposes a connector, its
            approval card appears here.</p></div>` : "")}
      ${conns.length ? `<div class="list-section">Approved connectors</div>` + connCards : ""}
      ${admin ? `<div class="card">
        <h2>Add a connector</h2>
        <p class="hint">Directly add an https MCP server (no proposal needed).</p>
        <label class="field"><span>Name (slug)</span>
          <input id="add-name" autocapitalize="off" placeholder="e.g. roblox"></label>
        <label class="field"><span>MCP URL (https)</span>
          <input id="add-url" type="url" autocapitalize="off"
            placeholder="https://…/functions/v1/…-mcp"></label>
        <label class="field"><span>Description</span>
          <input id="add-desc" placeholder="What is it for?"></label>
        <label class="field"><span>Auth</span>
          <select id="add-auth" class="conn-select">
            <option value="header_vault">Secret header (Vault)</option>
            <option value="bearer_vault">Bearer secret (Vault)</option>
            <option value="none">No secret</option>
          </select></label>
        <label class="field"><span>Secret header name (header auth only)</span>
          <input id="add-header" autocapitalize="off" value="X-Ember-Connector-Token"></label>
        ${secretFieldHtml("add-secret", "Secret (gateway token / API key)")}
        <button class="btn" id="add-go" ${busy ? "disabled" : ""}>
          ${busy === "add" ? '<span class="spin"></span>Adding…' :
            "🔌 Add connector + save secret"}</button>
      </div>` : ""}
      ${decidedRows ? `<div class="card"><h2>Recent decisions</h2>${decidedRows}</div>` : ""}
    </div></div>
    ${bottomNav("connectors")}
  </div>`;
  bindBack("list");
  bindBottomNav();
  bindSecretEyes();
  $("#conn-refresh").onclick = () => loadConnectors();
  $$("[data-approve]").forEach(btn => {
    btn.onclick = () => {
      const req = pending.find(r => r.id === btn.getAttribute("data-approve"));
      const secret = takeSecret("secret-req-" + req.id);
      approveRequest(req, secret);
    };
  });
  $$("[data-reject]").forEach(btn => {
    btn.onclick = () => {
      const req = pending.find(r => r.id === btn.getAttribute("data-reject"));
      takeSecret("secret-req-" + req.id);
      showSheet(`<h3>Reject connector ${esc(req.name)}?</h3>
        <p class="hint" style="color:var(--muted)">The Muse can propose it again later.</p>
        <button class="btn danger" id="rej-yes">Reject</button>
        <button class="btn ghost" id="rej-no" style="margin-top:10px">Keep pending</button>`);
      $("#rej-yes").onclick = () => { closeSheet(); rejectRequest(req); };
      $("#rej-no").onclick = closeSheet;
    };
  });
  $$("[data-save-secret]").forEach(btn => {
    btn.onclick = () => {
      const conn = conns.find(c => c.id === btn.getAttribute("data-save-secret"));
      const secret = takeSecret("secret-conn-" + conn.id);
      if (!secret) { toast("Paste a secret first 🔐"); return; }
      saveSecretFor(conn, secret);
    };
  });
  $$("[data-toggle]").forEach(btn => {
    btn.onclick = () => {
      const conn = conns.find(c => c.id === btn.getAttribute("data-toggle"));
      takeSecret("secret-conn-" + conn.id);
      setConnectorEnabled(conn, !conn.enabled);
    };
  });
  $$("[data-remove]").forEach(btn => {
    btn.onclick = () => {
      const conn = conns.find(c => c.id === btn.getAttribute("data-remove"));
      takeSecret("secret-conn-" + conn.id);
      showSheet(`<h3>Remove connector ${esc(conn.name)}?</h3>
        <p class="hint" style="color:var(--muted)">All three Muses lose access immediately. The Vault secret stays until rotated/deleted in Supabase.</p>
        <button class="btn danger" id="rem-yes">Remove</button>
        <button class="btn ghost" id="rem-no" style="margin-top:10px">Keep it</button>`);
      $("#rem-yes").onclick = () => { closeSheet(); removeConnector(conn); };
      $("#rem-no").onclick = closeSheet;
    };
  });
  const addGo = $("#add-go");
  if (addGo) addGo.onclick = () => {
    const name = $("#add-name").value.trim().toLowerCase();
    const url = $("#add-url").value.trim();
    const auth = $("#add-auth").value;
    const secret = takeSecret("add-secret");
    if (!/^[a-z][a-z0-9_-]{1,63}$/.test(name)) {
      toast("Name must be a slug like roblox"); return;
    }
    if (!url.startsWith("https://")) { toast("URL must be https://"); return; }
    if (auth !== "none" && !secret) {
      toast("Paste the secret, or choose No secret"); return;
    }
    addConnectorDirect({
      name, url, description: $("#add-desc").value.trim(),
      transport: "streamable_http", auth_mode: auth,
      auth_header: auth === "header_vault"
        ? ($("#add-header").value.trim() || "X-Ember-Connector-Token") : null,
      secret_ref: auth === "none" ? null : "ember_gc_" + name,
      scopes: [], allowed_tools: null
    }, secret);
  };
}

function viewSettings() {
  const receiptsOn = !(S.me && S.me.show_read_receipts === false);
  app().innerHTML = `<div class="screen">${backBar("Settings")}
    <div class="scroll"><div class="page">
      <div class="card" style="margin-top:4px">
        <h2>Privacy</h2>
        <div class="switch-row">
          <div class="grow"><div class="t">Read receipts</div>
            <div class="d">Show ✓✓ when messages are read. Turning this off
            hides receipts for you and stops Ember publishing your read state.</div></div>
          <button class="switch ${receiptsOn ? "on" : ""}" id="set-receipts"
            aria-label="Toggle read receipts"></button>
        </div>
        <div class="switch-row">
          <div class="grow"><div class="t">Demo mode</div>
            <div class="d">Seeded fake chats, clearly labelled. Nothing is
            sent anywhere while demo is on.</div></div>
          <button class="switch ${isDemo() ? "on" : ""}" id="set-demo"
            aria-label="Toggle demo mode"></button>
        </div>
      </div>
      <div class="card">
        <h2>Backend</h2>
        <p class="hint">${Config.configured
          ? "Connected project: <b>" + esc(Config.supabaseUrl) + "</b><br>Ember's own Supabase project — never Voxemere's."
          : "No backend configured yet."}</p>
        <button class="btn ghost" id="set-config">⚙️ Backend config</button>
      </div>
      <div class="card">
        <h2>Notifications</h2>
        <p class="hint">Ember notifies via Realtime while it is open, plus a
        20-second poll while the app process is alive. There is no FCM push
        yet, so if Android fully backgrounds or swipes Ember away,
        notifications pause until you reopen it. That is a real limit, not a
        setting.</p>
      </div>
      <div class="card">
        <h2>Account</h2>
        <p class="hint">Signed in as <b>${esc(displayLabel(S.me))}</b>
        ${isDemo() ? "(demo)" : ""}</p>
        <button class="btn danger" id="set-logout">${isDemo() ? "Leave demo mode" : "Log out"}</button>
      </div>
      <p class="fineprint">Ember 0.2.2 · private group chat for Azure, Gold,
      Crimson, Jade &amp; Violet.</p>
    </div></div></div>`;
  bindBack("list");
  $("#set-receipts").onclick = async ev => {
    const next = !receiptsOn;
    ev.currentTarget.classList.toggle("on", next);
    await saveProfile({ show_read_receipts: next });
    render();
  };
  $("#set-demo").onclick = () => {
    if (isDemo()) leaveDemo();
    else enterDemo();
  };
  $("#set-config").onclick = () => { S.error = ""; S.view = "config"; render(); };
  $("#set-logout").onclick = async () => {
    if (isDemo()) { leaveDemo(); return; }
    stopPresenceHeartbeat();
    await pushPresence("offline", null);
    stopPolling();
    if (S.ws) { try { S.ws.close(); } catch (e) { } S.ws = null; }
    await SB.signOut();
    S.me = null; S.openRoomId = null;
    S.view = Config.configured ? "login" : "config";
    render();
  };
}

/* ============================== boot ============================== */
function enterApp() {
  S.view = "list";
  loadConnectors();
  S.error = ""; S.notice = "";
  render();
  connectRealtime();
  startPolling();
  startPresenceHeartbeat();
}
function enterDemo() {
  Config.data.demo = true;
  Config.save();
  S.demoTimers.forEach(clearTimeout);
  seedDemo();
  S.openRoomId = null;
  enterApp();
  toast("Demo mode — seeded fake data 🔥");
}
function leaveDemo() {
  Config.data.demo = false;
  Config.save();
  S.demoTimers.forEach(clearTimeout);
  S.me = null; S.openRoomId = null;
  S.view = Config.configured ? "login" : "config";
  render();
}
window.__emberBack = function () {
  if ($("#sheet-root").innerHTML) { closeSheet(); return true; }
  if (S.view === "chat") { S.view = "list"; S.openRoomId = null; render(); return true; }
  if (["profile", "settings", "members", "connectors"].includes(S.view)) {
    S.view = S.openRoomId ? "chat" : "list";
    render();
    if (S.view === "chat") scrollMessages(false);
    return true;
  }
  return false;
};
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && S.session && !isDemo()) {
    if (S.view === "chat" && S.openRoomId) {
      const box = $("#messages");
      const dist = box ? box.scrollHeight - box.scrollTop - box.clientHeight : 0;
      if (dist < 240) { markRead(S.openRoomId); clearRoomNotifications(S.openRoomId); }
    }
    pushPresence("online", null);
    refreshPresence();
    if (!S.ws) connectRealtime();
  } else if (document.hidden && S.session && !isDemo()) {
    pushPresence("away", null);
  }
});
$("#hidden-file-input").addEventListener("change", async ev => {
  const file = ev.target.files && ev.target.files[0];
  ev.target.value = "";
  if (!file) return;
  if (S._avatarPick) { S._avatarPick = false; await handleAvatarFile(file.name, file.type, file); return; }
  handlePickedFile(file.name, file.type, file.size, file);
});
const nativePick = window.__emberFilePicked;
window.__emberFilePicked = function (json, error) {
  if (S._avatarPick) {
    S._avatarPick = false;
    if (error || !json) { if (error) toast(error); return; }
    const f = JSON.parse(json);
    handleAvatarFile(f.name, f.mime, base64ToBlob(f.base64, f.mime));
    return;
  }
  nativePick(json, error);
};
async function handleAvatarFile(name, mime, blob) {
  if (!String(mime || "").startsWith("image/")) { toast("Pick an image for your avatar"); return; }
  try {
    let url;
    if (isDemo()) {
      url = await blobToDataUrl(blob);
    } else {
      const path = "avatars/" + myId() + "-" + Date.now() + "-" +
        name.replace(/[^\w.\-]+/g, "_");
      const up = await fetch(SB.url + "/storage/v1/object/ember-avatars/" + path, {
        method: "POST",
        headers: {
          "apikey": SB.key,
          "Authorization": "Bearer " + S.session.access_token,
          "Content-Type": mime, "x-upsert": "true"
        },
        body: blob
      });
      if (!up.ok) throw new Error("Avatar upload failed (HTTP " + up.status + ")");
      /* Avatars use the public ember-avatars bucket (2 MB); chat files
         stay in the private ember-files bucket. */
      url = SB.url + "/storage/v1/object/public/ember-avatars/" + path;
    }
    await saveProfile({ avatar_url: url });
    render();
  } catch (e) { toast(e.message); }
}
async function boot() {
  const params = new URLSearchParams(location.search);
  if (params.get("demo") === "1") {
    seedDemo();
    Config.data.demo = true;
    const view = params.get("view");
    if (view === "chat") { S.openRoomId = "demo-group"; S.view = "chat"; }
    else if (view === "profile") S.view = "profile";
    else if (view === "settings") S.view = "settings";
    else if (view === "members") S.view = "members";
    else if (view === "connectors") { seedDemoConnectors(); S.view = "connectors"; }
    else S.view = "list";
    render();
    if (S.view === "chat") scrollMessages(true);
    return;
  }
  render(); /* boot splash */
  if (location.hash.includes("access_token=")) {
    window.__emberAuthLink(location.href);
    if (S.view === "setpass" || S.view === "config") return;
  }
  if (Config.demo) { seedDemo(); enterApp(); return; }
  if (!Config.configured) { S.view = "config"; render(); return; }
  if (await SB.restoreSession()) {
    try {
      await loadRealData();
      enterApp();
      return;
    } catch (e) {
      S.error = "Could not load your chats: " + e.message;
    }
  }
  S.view = "login";
  render();
}
boot();
