/**
 * Gleichtakt — sync server
 *
 * Responsibilities:
 *  1. Serve the static frontend from ./public
 *  2. Proxy pixeldrain metadata API (avoids any CORS trouble; video itself
 *     streams directly from pixeldrain, never through this server)
 *  3. WebSocket relay: rooms, clock-sync pings, play/pause/seek/load/report
 *     messages. The server is the shared clock authority (Date.now()).
 *
 * The server holds minimal room state (last playback command) so that a
 * client joining late can catch up to the current position.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
};

/* ------------------------------------------------------------------ */
/* HTTP: static files + pixeldrain metadata proxy                      */
/* ------------------------------------------------------------------ */

async function proxyPixeldrain(res, apiPath) {
  try {
    const upstream = await fetch('https://pixeldrain.net/api' + apiPath, {
      headers: { 'User-Agent': 'Gleichtakt/1.0 (private watch-together tool)' },
    });
    const body = await upstream.text();
    res.writeHead(upstream.status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  } catch (err) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, message: 'Upstream fetch failed: ' + err.message }));
  }
}

/* Fetch a YouTube video's title via its public oEmbed endpoint. Proxied
 * server-side because oEmbed doesn't send CORS headers for arbitrary origins.
 * Purely cosmetic (nicer episode label) — the player works without it. */
async function proxyOembed(res, videoId) {
  try {
    const target = 'https://www.youtube.com/oembed?format=json&url=' +
      encodeURIComponent('https://www.youtube.com/watch?v=' + videoId);
    const upstream = await fetch(target, {
      headers: { 'User-Agent': 'Gleichtakt/1.0 (private watch-together tool)' },
    });
    const body = await upstream.text();
    res.writeHead(upstream.status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  } catch (err) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'oEmbed fetch failed: ' + err.message }));
  }
}

/* Stream the raw video through us. A server-side fetch carries no Referer and
 * no Sec-Fetch-* headers, so pixeldrain's embed/hotlink guard never trips —
 * unlike a browser <video> pointed straight at pixeldrain, which gets a 403
 * "embed_not_allowed" for lists locked to a specific embed domain. Range
 * requests are forwarded verbatim so native seeking still works. */
async function proxyStream(req, res, fileId) {
  let upstreamBody = null;
  try {
    const headers = { 'User-Agent': 'Gleichtakt/1.0 (private watch-together tool)' };
    if (req.headers.range) headers['Range'] = req.headers.range;
    if (req.headers['if-range']) headers['If-Range'] = req.headers['if-range'];

    const upstream = await fetch(`https://pixeldrain.net/api/file/${fileId}`, { headers });

    const out = {};
    for (const h of ['content-type', 'content-length', 'content-range',
                     'accept-ranges', 'last-modified', 'etag']) {
      const v = upstream.headers.get(h);
      if (v) out[h] = v;
    }
    out['Cache-Control'] = 'no-store';
    res.writeHead(upstream.status, out);

    if (req.method === 'HEAD' || !upstream.body) { res.end(); return; }

    upstreamBody = Readable.fromWeb(upstream.body);
    upstreamBody.on('error', () => res.destroy());
    res.on('close', () => upstreamBody.destroy());   // client seeked/left → stop pulling bytes
    upstreamBody.pipe(res);
  } catch (err) {
    if (upstreamBody) upstreamBody.destroy();
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, message: 'Stream failed: ' + err.message }));
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  // --- pixeldrain proxy (IDs are strictly validated) ---
  let m;
  if ((m = url.pathname.match(/^\/api\/pixeldrain\/list\/([A-Za-z0-9_-]{1,32})$/))) {
    return proxyPixeldrain(res, `/list/${m[1]}`);
  }
  if ((m = url.pathname.match(/^\/api\/pixeldrain\/file\/([A-Za-z0-9_-]{1,32})\/info$/))) {
    return proxyPixeldrain(res, `/file/${m[1]}/info`);
  }
  if ((m = url.pathname.match(/^\/api\/pixeldrain\/stream\/([A-Za-z0-9_-]{1,32})$/))) {
    return proxyStream(req, res, m[1]);
  }
  if ((m = url.pathname.match(/^\/api\/youtube\/oembed\/([A-Za-z0-9_-]{1,20})$/))) {
    return proxyOembed(res, m[1]);
  }

  // --- static files ---
  let filePath = url.pathname === '/' ? '/index.html' : url.pathname;
  filePath = path.normalize(filePath).replace(/^(\.\.[/\\])+/, '');
  const abs = path.join(PUBLIC_DIR, filePath);
  if (!abs.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); return res.end('Forbidden');
  }
  fs.readFile(abs, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(abs)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
});

/* ------------------------------------------------------------------ */
/* WebSocket: rooms and message relay                                  */
/* ------------------------------------------------------------------ */

const wss = new WebSocketServer({ server, path: '/ws' });

/** roomId -> { clients: Map<clientId, ws>, state: PlaybackState|null } */
const rooms = new Map();
let nextClientId = 1;

function roomOf(ws) {
  return ws._meta && ws._meta.room ? rooms.get(ws._meta.room) : undefined;
}

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

/** Broadcast to everyone in the room except `exceptWs` (pass null for all). */
function broadcast(roomId, obj, exceptWs) {
  const room = rooms.get(roomId);
  if (!room) return;
  for (const client of room.clients.values()) {
    if (client !== exceptWs) send(client, obj);
  }
}

wss.on('connection', (ws) => {
  ws._meta = { id: nextClientId++, room: null, name: 'Viewer' };
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    switch (msg.type) {
      /* ---- clock sync: reply immediately, echo client timestamp ---- */
      case 'ping': {
        send(ws, { type: 'pong', t0: msg.t0, serverTime: Date.now() });
        break;
      }

      /* ---- join a room ---- */
      case 'join': {
        const roomId = String(msg.room || '').slice(0, 64);
        if (!roomId) return;
        // leave previous room if any
        leaveRoom(ws);
        ws._meta.room = roomId;
        ws._meta.name = String(msg.name || 'Viewer').slice(0, 40);

        let room = rooms.get(roomId);
        if (!room) { room = { clients: new Map(), state: null, audio: null }; rooms.set(roomId, room); }
        room.clients.set(ws._meta.id, ws);

        const peers = [...room.clients.values()]
          .filter((c) => c !== ws)
          .map((c) => ({ id: c._meta.id, name: c._meta.name }));

        send(ws, {
          type: 'joined',
          selfId: ws._meta.id,
          room: roomId,
          peers,
          state: room.state,          // late joiners catch up from this
          audio: room.audio,          // alternate audio track, if one is set for this room
          serverTime: Date.now(),
        });
        broadcast(roomId, { type: 'peer-joined', id: ws._meta.id, name: ws._meta.name }, ws);
        break;
      }

      /* ---- playback control: relay + remember as room state ---- */
      case 'play': {
        const room = roomOf(ws);
        if (!room) return;
        room.state = {
          ...(room.state || {}),
          paused: false,
          mediaTime: Number(msg.mediaTime) || 0,
          stateAt: Number(msg.executeAt) || Date.now(),
        };
        relay(ws, msg);
        break;
      }
      case 'pause':
      case 'seek': {
        const room = roomOf(ws);
        if (!room) return;
        room.state = {
          ...(room.state || {}),
          paused: msg.type === 'pause' ? true : !!msg.paused,
          mediaTime: Number(msg.mediaTime) || 0,
          stateAt: Date.now(),
        };
        relay(ws, msg);
        break;
      }
      case 'load': {
        const room = roomOf(ws);
        if (!room) return;
        room.state = {
          item: Number(msg.item) || 0,
          paused: true,
          mediaTime: 0,
          stateAt: Date.now(),
        };
        relay(ws, msg);
        break;
      }

      /* ---- alternate audio track: remember for late joiners + relay ---- */
      case 'audio': {
        const room = roomOf(ws);
        if (!room) return;
        const url = String(msg.url || '').slice(0, 2000);
        if (!url) return;
        room.audio = url;
        relay(ws, { type: 'audio', url });
        break;
      }

      /* ---- drift reports & buffering notices: pure relay ---- */
      case 'report':
      case 'stall':
      case 'ready': {
        relay(ws, msg);
        break;
      }
    }
  });

  ws.on('close', () => leaveRoom(ws));
});

function relay(ws, msg) {
  broadcast(ws._meta.room, {
    ...msg,
    from: { id: ws._meta.id, name: ws._meta.name },
    serverTime: Date.now(),
  }, ws);
}

function leaveRoom(ws) {
  const roomId = ws._meta.room;
  if (!roomId) return;
  const room = rooms.get(roomId);
  if (room) {
    room.clients.delete(ws._meta.id);
    broadcast(roomId, { type: 'peer-left', id: ws._meta.id, name: ws._meta.name });
    if (room.clients.size === 0) rooms.delete(roomId);
  }
  ws._meta.room = null;
}

/* keep-alive: terminate dead sockets so rooms don't fill with ghosts */
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, () => {
  console.log(`Gleichtakt running on http://localhost:${PORT}`);
});
