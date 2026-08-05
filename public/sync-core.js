"use strict";
/* =====================================================================
   Gleichtakt — shared sync core (loaded by both index.html and remote.html)

   Everything here is UI-free: link parsing, room-key/metadata, the
   WebSocket relay client, clock sync, and the play/pause/seek orchestration
   that decides *what* to broadcast and *when*. Player adapters (Html5Player,
   createYouTubePlayer, HeadlessPlayer) and all DOM/rendering stay in the
   page that uses them — this file only knows about the shared `player`
   variable through its adapter-contract methods (time/paused/play/pause/
   seek/load/whenReady/setRate/ready), never about any specific element.

   Loaded as a plain classic <script> (no type="module"), so everything
   declared at top level here is directly usable by name in the page's own
   inline <script> that follows it — same single shared scope as when this
   was all one file.
   ===================================================================== */

const $ = (id) => document.getElementById(id);
const BASE = location.pathname.replace(/\/[^/]*$/, "");

const PLAY_LEAD_MS = 500;
const REPORT_EVERY = 2000;

const S = {
  ref: null,
  provider: null,
  files: [],
  item: 0,
  room: null,
  selfId: null,
  name: "Viewer",
  peers: new Map(),
  clockOffset: 0,
  joined: false,
  playTimer: null,
  lastPlay: null,
};

const srvNow = () => Date.now() + S.clockOffset;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const fmtT = (s) => {
  s = Math.max(0, s | 0);
  const h = (s / 3600) | 0, m = ((s % 3600) / 60) | 0, ss = s % 60;
  return (h ? h + ":" : "") + String(m).padStart(h ? 2 : 1, "0") + ":" + String(ss).padStart(2, "0");
};

/* ---- active player (any adapter satisfying the contract) ---- */
let player = null;
window.GT = { S, player: () => player };

const doPlay  = () => { if (player) player.play(); };
const doPause = () => { if (player) player.pause(); };
const setTime = (t) => { if (player) player.seek(t); };

/* ========== SOURCE PARSING ========== */
function parsePixeldrain(u) {
  if (!/pixeldrain\.(net|com)$/.test(u.hostname)) return null;
  let m;
  if ((m = u.pathname.match(/^\/l\/([A-Za-z0-9_-]+)/))) {
    const im = u.hash.match(/item=(\d+)/);
    return { provider: "pixeldrain", kind: "list", id: m[1], item: im ? +im[1] : 0 };
  }
  if ((m = u.pathname.match(/^\/(?:u|api\/file)\/([A-Za-z0-9_-]+)/))) {
    return { provider: "pixeldrain", kind: "file", id: m[1], item: 0 };
  }
  return null;
}
function parseYouTube(u) {
  const host = u.hostname.replace(/^www\./, "");
  let id = null;
  if (host === "youtu.be") {
    id = u.pathname.slice(1).split("/")[0];
  } else if (host === "youtube.com" || host === "m.youtube.com" || host === "music.youtube.com") {
    if (u.pathname === "/watch") id = u.searchParams.get("v");
    else { const m = u.pathname.match(/^\/(?:embed|shorts|v)\/([A-Za-z0-9_-]+)/); if (m) id = m[1]; }
  }
  if (id && /^[A-Za-z0-9_-]{6,20}$/.test(id)) return { provider: "youtube", kind: "video", id, item: 0 };
  return null;
}

const isHlsUrl = (url) => /\.m3u8(\?|#|$)/i.test(url);

/* Direct video URL – any URL that is not handled above */
function parseDirect(u) {
  return { provider: "direct", kind: "video", url: u.href, item: 0 };
}

function parseSource(input) {
  let u;
  try { u = new URL(input.trim()); } catch { return null; }
  const yt = parseYouTube(u);
  if (yt) return yt;
  const pd = parsePixeldrain(u);
  if (pd) return pd;
  return parseDirect(u);
}

const fileUrl = (fileId) => `${BASE}/api/pixeldrain/stream/${fileId}`;
function sourceForItem(i) {
  const f = S.files[i];
  if (S.provider === "youtube") return { videoId: f.videoId };
  if (S.provider === "direct") return { src: f.url, hls: isHlsUrl(f.url) };
  return { src: fileUrl(f.id) };
}

async function loadMetadata(ref) {
  if (ref.provider === "youtube") {
    let title = "";
    try {
      const r = await fetch(`${BASE}/api/youtube/oembed/${ref.id}`);
      const j = await r.json();
      if (j && j.title) title = j.title;
    } catch { /* optional */ }
    S.files = [{ videoId: ref.id, name: title || "YouTube video", mime: "video/youtube" }];
    document.title = (title || "YouTube") + " — Gleichtakt";
    return;
  }
  if (ref.provider === "direct") {
    let name = ref.url.split('/').pop() || "Direct video";
    name = name.split('?')[0];
    S.files = [{ url: ref.url, name, mime: "video/mp4" }];
    document.title = name + " — Gleichtakt";
    return;
  }
  // pixeldrain
  if (ref.kind === "list") {
    const r = await fetch(`${BASE}/api/pixeldrain/list/${ref.id}`);
    const j = await r.json();
    if (!j.success) throw new Error(j.message || "List not found");
    S.files = j.files.map((f) => ({ id: f.id, name: f.name, mime: f.mime_type || "" }));
    document.title = (j.title || "Gleichtakt") + " — Gleichtakt";
  } else {
    const r = await fetch(`${BASE}/api/pixeldrain/file/${ref.id}/info`);
    const j = await r.json();
    if (!j.success) throw new Error(j.message || "File not found");
    S.files = [{ id: j.id, name: j.name, mime: j.mime_type || "video/mp4" }];
    document.title = j.name + " — Gleichtakt";
  }
}

/* State-only half of switching the active item — no DOM. Callers do their
   own rendering (episode list, now-playing title, …) after this returns. */
function applyItemChange(i) {
  if (!S.files[i]) return false;
  S.item = i;
  clearTimeout(S.playTimer);
  if (player) player.load(sourceForItem(i));
  return true;
}

/* ========== ROOM KEY ========== */
async function computeRoomKey(ref) {
  let canonical;
  if (ref.provider === "youtube") {
    canonical = `yt:${ref.id}`;
  } else if (ref.provider === "direct") {
    canonical = `direct:${ref.url}`;
  } else {
    canonical = `pd:${ref.kind}:${ref.id}`;
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 12);
}

/* ========== CLOCK SYNC & WEBSOCKET ========== */
let pingSamples = [];
function startClockSync() {
  pingSamples = [];
  let sent = 0;
  const one = () => {
    wsSend({ type: "ping", t0: Date.now() });
    if (++sent < 6) setTimeout(one, 180);
  };
  one();
  setInterval(one, 45000);
}
function onPong(msg) {
  const t1 = Date.now();
  const rtt = t1 - msg.t0;
  const offset = msg.serverTime - (msg.t0 + t1) / 2;
  pingSamples.push({ rtt, offset });
  pingSamples.sort((a, b) => a.rtt - b.rtt);
  pingSamples = pingSamples.slice(0, 8);
  S.clockOffset = pingSamples[0].offset;
}

let ws = null, reconnectDelay = 1000;
function wsSend(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

/* `handleMsg(msg)` does all page-specific reaction to incoming messages.
   `onOpen()`/`onClose()` are optional hooks for the two DOM touch-points
   (connection indicator, "reconnecting…" status) that differ per page. */
function connect(handleMsg, { onOpen, onClose } = {}) {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}${BASE}/ws`);
  ws.addEventListener("open", () => {
    reconnectDelay = 1000;
    startClockSync();
    wsSend({ type: "join", room: S.room, name: S.name });
    if (onOpen) onOpen();
  });
  ws.addEventListener("close", () => {
    S.joined = false;
    if (onClose) onClose();
    setTimeout(() => connect(handleMsg, { onOpen, onClose }), reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 15000);
  });
  ws.addEventListener("message", (ev) => {
    let msg; try { msg = JSON.parse(ev.data); } catch { return; }
    handleMsg(msg);
  });
}

/* ========== INCOMING-MESSAGE STATE HELPERS ==========
   Each mutates S/player only; callers add their own UI reaction on top. */
function applyJoined(msg) {
  S.selfId = msg.selfId;
  S.joined = true;
  S.peers.clear();
  msg.peers.forEach((p) => S.peers.set(p.id, p.name));
}
function applyPeerJoined(msg) { S.peers.set(msg.id, msg.name); }
function applyPeerLeft(msg) { S.peers.delete(msg.id); }
function applyPause(msg) {
  clearTimeout(S.playTimer);
  S.lastPlay = null;
  doPause();
  setTime(msg.mediaTime);
  if (player) player.setRate(1);
}
function applySeek(msg) { setTime(msg.mediaTime); }

/* Resume into an already-running room (on join, or reconnect catch-up). */
function applyRoomState(st, { onItemChange } = {}) {
  const targetItem = st.item || 0;
  if (targetItem !== S.item && applyItemChange(targetItem) && onItemChange) onItemChange(targetItem);
  const settle = () => {
    if (st.paused) {
      setTime(st.mediaTime || 0);
    } else {
      // Reconstruct the same shape schedulePlay() would have produced, so
      // paused()/time() (and, for real adapters, the stale-report guard in
      // onPeerReport) work correctly for a client resuming mid-playback.
      S.lastPlay = { mediaTime: st.mediaTime || 0, executeAt: st.stateAt };
      setTime((st.mediaTime || 0) + Math.max(0, (srvNow() - st.stateAt) / 1000));
      doPlay();
    }
  };
  if (player) player.whenReady(settle);
}

/* ========== PLAYBACK ORCHESTRATION ========== */
function requestSharedPlay(fromTime) {
  const executeAt = srvNow() + PLAY_LEAD_MS;
  wsSend({ type: "play", mediaTime: fromTime, executeAt });
  schedulePlay(fromTime, executeAt);
}

function schedulePlay(mediaTime, executeAt) {
  clearTimeout(S.playTimer);
  S.lastPlay = { mediaTime, executeAt };
  const delay = executeAt - srvNow();
  if (delay <= 0) {
    setTime(mediaTime + (-delay) / 1000);
    doPlay();
  } else {
    setTime(mediaTime);
    S.playTimer = setTimeout(doPlay, delay);
  }
}

/* Outbound drift reports. Inert wherever the active player's ready() is
   always false (HeadlessPlayer on remote.html has nothing to report). */
setInterval(() => {
  if (!player || !S.joined || player.paused() || !player.ready()) return;
  wsSend({ type: "report", mediaTime: player.time(), atServer: srvNow(), playing: true });
}, REPORT_EVERY);
