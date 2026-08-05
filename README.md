# Gleichtakt

**Watch a video together, in perfect sync, no matter how far apart you are.**

Paste a video link, share the room, and play/pause/seek are mirrored between
everyone in that room in real time — drift correction keeps playback within
tens of milliseconds of each other, even across a long-distance connection.
No accounts, no signup, no key exchange: pasting the same link puts everyone
in the same room automatically.

## Features

- **Three source types, one link box** — paste any of:
  - a [pixeldrain](https://pixeldrain.net) list or file link (`pixeldrain.net/l/…`, `/u/…`)
  - a YouTube link (`youtube.com/watch?v=…`, `youtu.be/…`)
  - a direct video URL, including HLS streams (`.m3u8`)
- **Tight sync** — a drift-correction engine keeps everyone within ~tens of ms
  of each other, nudging playback speed instead of visibly jumping.
- **No accounts** — the room is derived from a hash of the video link. Paste
  the same link, land in the same room. A "copy invite link" button skips
  even that.
- **Live sync meter** — see your current drift to the room in real time.
- **Video never touches the server** — pixeldrain and direct sources stream
  straight from their origin to your browser; only small JSON control
  messages (play/pause/seek/drift reports) go through the relay.
- **Remote control mode** — join a room as a lean, mobile-optimized button
  pad (▶/⏸, ±5s, ±10s) instead of loading the video — handy for controlling
  a PC plugged into a TV from your phone, solo or in a group, without
  spending mobile data on a stream you're not even watching.

## How it works

Every browser in a room runs the same **sync engine**, which speaks only in
"seconds of media time" and "server time" — never wall-clock guesses. A play
command means "start at media time M when the server clock reads T"; every
client (including whoever pressed play) converts T to their own local time
using a measured clock offset, so network latency asymmetry cancels out.
Pausing carries the exact pause position with it, and small ongoing drift is
corrected with a nearly imperceptible playback-speed nudge rather than a
jarring re-seek. The concrete video source (pixeldrain's `<video>` tag,
YouTube's IFrame API, or an HLS stream via `hls.js`) sits behind a small
adapter, so the sync engine itself doesn't care which one you're using.

For the full protocol, the sync algorithm, and the reasoning behind each
design decision, see **[ARCHITECTURE.md](ARCHITECTURE.md)**.

## Getting started

Requires Node.js 18+.

```bash
npm install
node server.js
```

Open **http://localhost:8080** in two browser windows:

1. Paste the same video link in both (pixeldrain, YouTube, or a direct video URL)
2. Enter a different name in each, click **Load & join room**
3. Mute one tab 🔇
4. Play / pause / scrub in one window — the other follows. The film-strip
   meter under the video shows your live sync offset.

Same link ⇒ same room (a hash of the link), so no key exchange is needed.
Alternatively, use **Copy invite link** once you've joined and send that
instead — it opens straight into the same room.

Only there to hit play/pause/skip — say, controlling a PC plugged into your
TV from your phone? Paste the same link and tap **Join as remote control**
instead of **Load & join room**: a lean button pad that never downloads the
video.

Run the protocol test suite with `node test-sync.js` (should print `12/12 passed`).

## Deployment

```bash
docker compose up -d --build      # listens on host port 8090 by default
```

Behind an nginx reverse proxy (subpath example, e.g. `yourdomain.com/gleichtakt/`)
— don't forget the WebSocket upgrade headers, they're the part that's easy to miss:

```nginx
location /gleichtakt/ {
    proxy_pass http://127.0.0.1:8090/;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 3600s;
    proxy_buffering off;              # video is streamed through the server; don't buffer it
    proxy_request_buffering off;
}
```

HTTPS on the site → the client uses `wss://` automatically, nothing to configure.

## Tech stack

Zero build step, zero framework:

| File | Purpose |
|---|---|
| `server.js` | Node `http` server: static files, pixeldrain metadata proxy, WebSocket room relay. Only runtime dependency: `ws`. |
| `public/sync-core.js` | Shared, UI-free logic (link parsing, room keys, WebSocket client, sync orchestration) used by both pages below. |
| `public/index.html` | The full-viewer frontend — video playback, sync meter, episode list. |
| `public/remote.html` | The lean remote-control page — button pad only, no video. |
| `test-sync.js` | Integration test: boots the server, simulates multiple clients, asserts the full relay protocol. |
| `Dockerfile`, `docker-compose.yml` | Container deployment. |

See **[ARCHITECTURE.md](ARCHITECTURE.md)** for how it all fits together, the
WebSocket protocol reference, and known limitations.
