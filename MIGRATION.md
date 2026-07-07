# Gleichtakt — Migration & Continuation Notes

Watch-together tool for pixeldrain videos. Two (or more) browsers join a room
and play/pause/seek in tight sync (target: <50 ms drift). Built July 2026 in a
Claude.ai session; this document is the handover for continuing in Claude Code.

## What exists and works

| File | Purpose |
|---|---|
| `server.js` | Node HTTP server: static files, pixeldrain metadata proxy, WebSocket room relay. No framework, only dependency is `ws`. |
| `public/index.html` | Entire frontend (HTML+CSS+JS in one file, ~750 lines). Vanilla JS, no build step. |
| `test-sync.js` | Integration test: boots the server, simulates 3 clients, asserts the full relay protocol. `node test-sync.js` → 12/12 passing as of handover. |
| `Dockerfile`, `docker-compose.yml` | Deployment. Host port 8090 → container 8080. |

Verified in the build sandbox: relay protocol (all 12 tests), static serving,
path-traversal rejection, client JS syntax. **Not yet verified** (sandbox had
no pixeldrain egress and no real browsers): the pixeldrain proxy against the
live API, and real two-browser playback. First manual test = step 1 below.

## How to run locally

```bash
npm install
node server.js            # → http://localhost:8080
node test-sync.js         # protocol integration test
```

Manual solo test: open http://localhost:8080 in two browser windows, paste the
same pixeldrain link (e.g. `https://pixeldrain.net/l/phsTwRmF#item=0`) in both,
join, mute one tab. Play/pause/seek in one window; watch the sync meter.
Note: `crypto.subtle` (room key hashing) requires a secure context — localhost
counts, plain `http://` on a LAN IP does not.

## Architecture

```
Browser A ──┐                        ┌── Browser B
  <video> ──┼── pixeldrain.net ──────┼── <video>      (video streams direct,
            │   /api/file/{id}       │                 never through our server)
            │                        │
            └── wss://…/ws ── Node relay ── wss://…/ws
                 JSON msgs    (rooms, clock          (metadata proxy:
                              authority, last        /api/pixeldrain/list/:id
                              playback state)        /api/pixeldrain/file/:id/info)
```

### Pixeldrain facts (verified against live site/API docs, July 2026)

- List page `pixeldrain.net/l/{id}` → JSON at `/api/list/{id}`, no auth,
  returns `files[]` with `id`, `name`, `mime_type`.
- Raw video at `https://pixeldrain.net/api/file/{fileId}` as `video/mp4`,
  supports HTTP range requests → native `<video>` seeking works.
- **Embed protection (bit us):** many lists (e.g. One Pace) set
  `embed_domains`. Pixeldrain returns `403 {embed_not_allowed}` when a request
  carries a cross-site `Referer` that isn't allowlisted — which is exactly what
  a bare `<video src=…>` on our page sends. The video then just never plays.
  Fix: `referrerpolicy="no-referrer"` on the `<video>` element. With no Referer
  header pixeldrain can't identify an embed origin and serves the file (206),
  so we keep direct streaming (no video bytes through our server).
- Metadata fetched through our server proxy to sidestep CORS entirely.
- Caveat: heavily-downloaded files can hit a bandwidth limit that demands a
  captcha for anonymous downloads → video simply won't load. Rare for 2 users.

### YouTube support (added on `feature/youtube-support`)

The sync engine is player-agnostic (it deals only in seconds + server time).
Concrete players sit behind a small **adapter** in `public/index.html`:

- `Html5Player(el)` — the pixeldrain path; behaviour identical to the original
  (`<video>`, fine `playbackRate` nudging, conductor holds / non-conductor corrects).
- `createYouTubePlayer(id)` — YouTube IFrame API. Loaded lazily only when a
  YouTube link is used (`https://www.youtube.com/iframe_api`, so any site CSP
  must allow youtube.com; our Node server sets none). Titles come from a small
  server proxy `/api/youtube/oembed/:id` (oEmbed has no CORS for us).

Each adapter turns *user* actions into engine callbacks
(`onUserPlay/Pause/Seek/Stall`) and swallows its own programmatic actions via a
per-adapter squelch. The WebSocket protocol below is **unchanged** — YouTube
rides the exact same messages, so `test-sync.js` still applies as-is.

**YouTube drift strategy (deliberately different from html5).** YouTube can only
change speed in coarse steps (0.25/0.5/1/1.25/…) and slowing down is jarring, so
it uses a *single lever*: whoever is BEHIND speeds up to the smallest available
rate > 1 (usually 1.25×) to catch the peer; whoever is ahead just holds at 1×.
A local 250 ms ticker drops the catcher back to 1× the instant it reaches the
peer (no overshoot waiting for the 2 s report). Big gap (> `YT_HARD_SEEK_S`) →
one hard seek. No conductor role needed — the antisymmetry of "behind catches,
ahead holds" prevents mutual chasing. YouTube has no native `seeked`/`waiting`
events, so a 250 ms poll detects user scrubs (abrupt currentTime jump) and
**ads/stalls** (content time frozen while we expect playback → reuses the synced
`reason:"buffer"` pause: one side stalls, both pause, press play to resume).
Constants: `YT_CATCHUP_MIN_S`, `YT_CATCHUP_STOP_S`, `YT_HARD_SEEK_S`,
`YT_SEEK_JUMP_S`, `YT_STALL_S`.

**Autoplay on the receiver (important — this bit us three times).** Browsers
allow a programmatic `seekTo()` without a user gesture but **block programmatic
play** on a player the viewer hasn't touched. Exact symptom: "stop syncs, play
only starts locally". Three defense layers, all needed:

1. **`allow="autoplay"` on the iframe at load time.** The Permissions Policy
   that delegates the page's autoplay right into the cross-origin YT frame.
   We build the iframe ourselves (`embed/…?enablejsapi=1&origin=…` + `allow=`)
   and hand it to `YT.Player` — the API's own div-replacement iframe can't be
   trusted to carry it. Without this, even *muted* play is blocked.
2. **Muted start** when this client has no sound gesture yet (`soundOk=false`,
   i.e. the receiver) — muted autoplay passes in Chrome-likes; a soft
   "🔊 Tap to turn on sound" prompt unmutes (`unblock()`).
3. **Verified start + real click.** Brave (and hardened setups) block even
   muted autoplay. 800 ms after every `play()` we check the player actually
   reached PLAYING/BUFFERING; if not → hard overlay "▶ Click to start
   watching". That click is a genuine user gesture, and the handler seeks to
   `S.lastPlay.mediaTime + elapsed` first, so a late click still lands in sync.

Related traps fixed alongside: a blocked play settles into `PAUSED`, which the
state handler must not misread as a user pause (1.5 s grace after play/seek);
and per API docs `seekTo()` from CUED *starts playback*, so `seek()` re-pauses
when the engine believes we're paused. (Html5 keeps the simpler reactive path —
`el.play()` returns a rejecting promise, no misread.)

**Backward seeks (the "can only seek forward" bug).** A user scrub moves
`getCurrentTime()` the moment the drag lands, while the player is still
BUFFERING toward it — but the poll's jump detector originally only looked at
PLAYING/PAUSED states, so it absorbed the new position silently during the
BUFFERING tick. Backward jumps were never broadcast; drift correction ("behind
catches up") then dragged the seeker forward to the furthest player again.
Forward seeks appeared to work only because the same correction dragged the
*peer* forward. Fixes: (1) jump detection includes BUFFERING; (2) stale
in-flight drift reports are dropped in `onPeerReport` when
`msg.atServer < S.lastPlay.executeAt` (a report sampled before the current play
epoch describes the pre-seek position); (3) `seek()` calls `stopCatch()` so a
running 1.25× catch-up never keeps chasing the pre-seek target. Verified with
the two-browser harness (scratchpad `repro-seek.cjs`): backward scrub → both
land at the target, 0–10 ms drift, no yank.

**Fall-in-line instead of restart.** A user play while the room is already
running (`S.lastPlay` set) means "let me in", not "restart everyone": the
client seeks to `lastPlay.mediaTime + elapsed` and does NOT broadcast. This is
also the Brave rescue path — pressing the player's own ▶ gives the iframe its
own activation (sound works from then on) and lands in sync without touching
the peer (verified: `repro-rescue.cjs`).

Not yet done: **playlist enumeration** (needs the Data API key, or reading
`getPlaylist()` off the IFrame player) — a playlist URL currently syncs just the
`v=` video. Room key for YouTube is `SHA-256("yt:{videoId}")`.

### WebSocket protocol (all messages JSON)

| Type | Direction | Payload | Notes |
|---|---|---|---|
| `ping` / `pong` | C→S / S→C | `t0`, → `t0, serverTime` | NTP-lite; client keeps offset of the lowest-RTT sample of 6, re-samples every 45 s |
| `join` | C→S | `room, name` | → `joined {selfId, peers, state, serverTime}` |
| `peer-joined` / `peer-left` | S→C | `id, name` | |
| `play` | relay | `mediaTime, executeAt` | executeAt is **server time**; server stores as room state |
| `pause` | relay | `mediaTime, reason?` | `reason:"buffer"` = auto-pause from a stalling client |
| `seek` | relay | `mediaTime, paused` | only sent while paused (seek-while-playing becomes a `play`) |
| `load` | relay | `item` | episode index switch |
| `report` | relay | `mediaTime, atServer, playing` | drift report every 2 s while playing |
| `ready` | relay | — | **reserved, unused**: hook for future auto-resume after buffering |

The server relays and stamps `from:{id,name}` + `serverTime`; it keeps only
`room.state = {item, paused, mediaTime, stateAt}` so late joiners can catch up.
Empty rooms are deleted; dead sockets reaped via ping every 30 s.

### Sync design decisions (the important part)

1. **Nobody plays "now".** A play request means "start media time M when the
   server clock reads T" (T = now + 500 ms lead). Both clients convert T to
   local time via their measured clock offset → latency asymmetry cancels.
   Even the person who pressed play waits for T (their click is intercepted:
   `play` event → immediate squelched pause → scheduled shared play).
2. **Pause is a re-sync.** The initiator's exact `currentTime` travels with
   the pause; everyone (receiver AND initiator stays where they were) sits at
   that timestamp. This is Tim's "jump back a bit" idea, done exactly instead
   of estimated.
3. **Seek while playing** = squelched pause + scheduled shared play from the
   new position (≈500 ms hiccup, perfect alignment after).
4. **Drift correction:** every 2 s each side reports `(mediaTime, serverTime)`.
   Receiver extrapolates the sender's position *now* and compares.
   Conductor = lowest client id; only non-conductors correct (no mutual
   chasing). |drift| < 25 ms → ignore; < 800 ms → `playbackRate = 1 + 0.5·diff`
   clamped to ±5 % (inaudible); ≥ 800 ms → single hard seek.
5. **Event squelching:** programmatic play/pause/seek each "arm" one expected
   DOM event which the handler "eats" (entries expire after 4 s so a missed
   event can't wedge it). This separates user intent from our own actions on
   the same `<video>` element. If you ever see message loops, look here first.
6. **Buffering:** a `waiting` event (outside seek/startup grace windows)
   broadcasts a synced pause with `reason:"buffer"`. Resume is currently
   **manual** (press play). Auto-resume via the reserved `ready` message is
   the top follow-up feature.
7. **Autoplay policy:** if `video.play()` is rejected (receiver never touched
   the page), a click-to-enable overlay appears. Invite-link flow avoids this
   in practice because joining requires a button click.

### Room keys

`SHA-256("pd:{kind}:{id}")`, hex, first 12 chars — computed client-side with
`crypto.subtle`. Same link ⇒ same room, no key exchange. Invite link encodes
the source URL in the fragment: `…/#src=<encoded pixeldrain url>`.

## Deployment on tkroeger.com

The client is base-path aware (`BASE` constant derived from
`location.pathname`), so both a subdomain and a subpath work.

```bash
docker compose up -d --build     # listens on host port 8090
```

nginx, subpath variant (matches the existing Kupferstich/hochzeit pattern) —
the WebSocket upgrade headers are the part that's easy to forget:

```nginx
location /gleichtakt/ {
    proxy_pass http://127.0.0.1:8090/;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 3600s;      # WS connections are long-lived
    proxy_buffering off;           # video now streams through /api/pixeldrain/stream — don't buffer it
    proxy_request_buffering off;
}
```

HTTPS on the site ⇒ client automatically uses `wss://`. Nothing to configure.

## Known limitations / next steps (roughly prioritized)

1. **Auto-resume after buffering** — stalled client sends `ready` when
   `canplaythrough` fires; conductor issues a scheduled play. Protocol slot
   already reserved.
2. **Real-world drift tuning** — the constants (`REPORT_EVERY=2000`,
   `NUDGE_MIN_S=0.025`, `HARD_SEEK_S=0.8`, `MAX_RATE_DELTA=0.05`,
   `PLAY_LEAD_MS=500`) are sensible first guesses; tune against a real
   300 km connection using the sync meter + session log.
3. **Fullscreen** — native control fullscreens only the `<video>`, so the
   gesture overlay/meter aren't visible in fullscreen. Rarely matters
   (overlay only appears on join). Fix if desired: custom fullscreen button
   on `.screenbox`.
4. **Reconnect catch-up** — on WS reconnect the client re-joins and gets room
   state, but if a video was mid-play the catch-up goes through
   `applyRoomState`; test this path with a real network drop.
5. **Scrub-spam** — dragging the timeline while paused fires many `seek`
   broadcasts. Harmless for 2 users; debounce if it ever matters.
6. **No persistence/auth** — rooms are ephemeral and anyone who knows the
   link can join. Fine for its purpose; add a shared secret to the hash input
   if the room key should not be derivable from the link alone.
7. **Subtitles** — pixeldrain serves raw files, so external `.srt`/`.vtt`
   could be loaded as a `<track>` (would need srt→vtt conversion client-side).

## Conventions for future sessions

- Zero-build vanilla JS; keep the frontend a single file unless it grows past
  ~1200 lines.
- Only runtime dependency: `ws`. Prefer it stays that way.
- All timing math in **server time**; convert at the edges via `srvNow()`.
- After protocol changes, extend `test-sync.js` and keep it green.
