# Architecture & Protocol Reference

This is the deep-dive companion to the [README](README.md): the WebSocket
protocol, the sync algorithm, and the reasoning behind non-obvious design
decisions. Read this before touching anything sync-related.

## Overview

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

Three static files, no build step:

| File | Purpose |
|---|---|
| `public/sync-core.js` | UI-free shared core: link parsing, room keys, metadata fetch, the WebSocket client, clock sync, and the play/pause/seek orchestration (`requestSharedPlay`/`schedulePlay`/`applyRoomState`/…). Loaded as a plain classic `<script src="sync-core.js">` by both pages below, so its top-level declarations (`S`, `connect`, `player`, …) are directly usable by name in each page's own inline script — same shared scope as if it were all one file, no import/export needed. |
| `public/index.html` | Full-viewer page: real player adapters (`Html5Player`, `createYouTubePlayer`), the sync meter/drift correction, episode list, session log. |
| `public/remote.html` | Lean, mobile-optimized remote-control page — see "Remote control" below. Never loads any of `index.html`'s player-adapter code. |

The sync engine is player-agnostic — it only deals in seconds of media time
and server time. Concrete video sources sit behind a small **adapter**, each
exposing the same API (`time()/duration()/paused()/ready()/setRate()/play()/
pause()/seek()/load()/whenReady()/correct()`) and turning *user* actions into
engine callbacks (`onUserPlay/Pause/Seek/Stall`):

- **`Html5Player(el)`** (`index.html`) — pixeldrain and direct video URLs.
  Plain `<video>`, fine `playbackRate` nudging for drift correction. Also
  handles HLS (`.m3u8`) streams: if the browser has no native HLS support
  (i.e. not Safari), it lazy-loads `hls.js` from a CDN and feeds it through
  `MediaSource` instead of setting `src` directly.
- **`createYouTubePlayer(id)`** (`index.html`) — YouTube IFrame API, loaded
  lazily only when a YouTube link is used.
- **`HeadlessPlayer()`** (`remote.html`) — no real media at all; see "Remote
  control" below.

### Pixeldrain facts

- List page `pixeldrain.net/l/{id}` → JSON at `/api/list/{id}`, no auth,
  returns `files[]` with `id`, `name`, `mime_type`.
- Raw video at `https://pixeldrain.net/api/file/{fileId}` as `video/mp4`,
  supports HTTP range requests → native `<video>` seeking works.
- **Embed protection:** some lists set `embed_domains`. Pixeldrain returns
  `403 {embed_not_allowed}` when a request carries a cross-site `Referer`
  that isn't allowlisted — which is exactly what a bare `<video src=…>` on
  our page sends. Fix: `referrerpolicy="no-referrer"` on the `<video>`
  element. With no Referer header pixeldrain can't identify an embed origin
  and serves the file (206), so direct streaming keeps working (no video
  bytes through our server).
- Metadata is fetched through our server proxy to sidestep CORS entirely.
- Caveat: heavily-downloaded files can hit a bandwidth limit that demands a
  captcha for anonymous downloads → video simply won't load. Rare for a
  two-person room.

### HLS / direct video URLs

Any link that isn't recognized as pixeldrain or YouTube is treated as a
direct video source (`parseDirect` in `public/index.html`). If the URL looks
like an HLS manifest (`.m3u8`), `Html5Player` routes it through `hls.js`
instead of setting `<video src>` directly, since only Safari can decode HLS
natively — every other engine has no built-in demuxer for it. `hls.js` is
loaded lazily from a CDN (same pattern as the YouTube IFrame API), so it adds
no npm dependency. Basic fatal-error recovery is wired up per the library's
documented pattern: network errors retry, media errors call
`recoverMediaError()`, anything else tears the instance down and logs it.

### Remote control

`remote.html` lets a device join a room purely to send play/pause/seek
commands — e.g. a phone controlling a PC that's plugged into a TV — without
ever loading the video. It's reached from `index.html`'s setup screen via a
second button ("Join as remote control") next to "Load & join room": both
buttons parse the same pasted link, but the remote one navigates straight to
`remote.html#src=<encoded link>&name=<encoded name>` instead of loading a
player, so `remote.html` never needs its own link-entry form.

No server-side changes were needed for this — `server.js` already relays
`play`/`pause`/`seek`/`load` to every other client in the room regardless of
what kind of client it is. A remote is just another WebSocket client sending
the exact same message shapes a real viewer would.

**`HeadlessPlayer()`** satisfies the adapter contract with no real media
behind it:
- `time()` — while playing, extrapolated from `S.lastPlay` (the same formula
  used throughout `sync-core.js`); while paused, a locally-held `pausedAt`.
- `paused()` — `!S.lastPlay`.
- `play()/pause()/setRate()/load()/show()/hide()/correct()` — no-ops, nothing
  to control.
- `ready()` — always `false`, which doubles as an opt-out: the shared
  outbound `report` interval in `sync-core.js` is gated on `player.ready()`,
  so a remote never sends (meaningless) drift reports.
- `whenReady(cb)` — calls `cb()` immediately, nothing to buffer.

**The one thing to get right when touching this adapter:** `pausedAt` is a
*second* source of truth alongside `S.lastPlay`, something no DOM-backed
adapter needs (a real `<video>`/iframe just *is* the source of truth for its
own position). A real adapter's `onUserPause`/`onUserSeek(t, paused=true)`
never call `seek()` themselves, because the native pause/seeked event that
triggered them already left `el.currentTime` at `t`. `remote.html`'s
`wireRemote()` — the headless counterpart to `index.html`'s `wirePlayer()` —
has no such event, so both of those callbacks call `p.seek(t)` explicitly to
update `pausedAt`. Forgetting this is the exact bug that made two consecutive
"+5s" taps while paused both compute from the same stale position instead of
compounding.

**`applyRoomState`** (in `sync-core.js`) needed one fix to support a remote
resuming into an already-playing room: it previously never set `S.lastPlay`
in its "not paused" branch, which real adapters didn't notice (they read
their own element's state), but left `HeadlessPlayer.paused()` permanently
and incorrectly `true` for a late-joining remote. Fixed by reconstructing
`S.lastPlay = { mediaTime: st.mediaTime || 0, executeAt: st.stateAt }` — a
1:1 mapping, since `server.js` already stores `stateAt` as the original
`executeAt` (`server.js:228`). This also fixes a latent issue for ordinary
late-joining full viewers: `onPeerReport`'s stale-report guard
(`if (S.lastPlay && msg.atServer < S.lastPlay.executeAt) return;`) was
silently inert for them before this fix, since `S.lastPlay` was never set on
join.

**Known limitation — conductor election.** `isConductor()` (`index.html`)
picks the room's lowest client id with no regard for whether that client
actually reports drift. In a room with **two or more real screens plus a
remote**, if the remote happens to have the lowest id, both real screens
would treat each other as non-conductor and could reintroduce the mutual-chasing
problem the conductor scheme exists to prevent (see design decision #4
below) — because the remote, whose `ready()` is always `false`, never sends
a report to correct against. This doesn't affect the primary 1-screen +
1-remote case (there's only one reporter either way). Not fixed for v1;
would need an explicit role flag to exclude non-reporting clients from the
election.

**Known limitation — secure context.** `computeRoomKey` needs
`crypto.subtle`, unavailable outside `localhost`/`https://` (see "Room keys"
below) — this already applied to `index.html`, but the most natural
remote-control setup (PC plugged into a TV, phone on the same Wi-Fi) invites
testing over a bare LAN `http://` address more than the original
watch-with-a-friend case does. `remote.html` surfaces a clear message if
`computeRoomKey` throws, but the underlying fix is the same as always: serve
over HTTPS (or test on `localhost`).

**Not implemented (v1 scope, by design):** converting an already-open
full-viewer session into remote-only mid-session (tearing down a live
`Html5Player`/YouTube adapter and replacing it with a `HeadlessPlayer`) —
the remote role can currently only be chosen on a fresh join. Also no
wake-lock (`navigator.wakeLock.request('screen')`) yet, so a remote sitting
idle between taps is a candidate for the phone's screen-timeout — a cheap
follow-up if it turns out to matter in practice.

### Alternate audio track (direct/HLS only)

Setup screen has a small, hidden-by-default toggle ("+ add a separate audio
track") that reveals an optional second URL field. When set (only honored
for `provider === "direct"`; silently skipped with a log line otherwise —
an optional, orthogonal field shouldn't block the whole join), it plays a
separately-hosted audio stream — e.g. a dub/translation of the same length
— **instead of** the video's own audio, e.g. `https://.../dub.m3u8` paired
with a video that only has the original-language track.

**Broadcast to the whole room, but applied locally.** Which URL to play is
room-wide state (so anyone who just pastes the plain video link — no invite
link, no knowledge of the feature — still hears the same dub as everyone
else), but *how* it's played back is a purely local concern: each device
already keeps its own video in sync with the room via the existing
mechanism, so each device's `altAudio` element only ever needs to track
*that device's own* video position — no new sync-over-network logic needed
for playback itself, only for propagating *which URL* to use.

A new `audio` WebSocket message (`{type:"audio", url}`) carries this: the
client that sets it sends `audio` right after `join`; the server relays it
to everyone else in the room and remembers it as `room.audio` (`server.js`,
alongside but separate from `room.state` — audio track selection shouldn't
be wiped by a `load`/episode-switch, which fully replaces `room.state`).
`room.audio` also rides along in the `joined` response, so a client who
joins later — including one who never touched the audio field — picks it
up automatically. The room key itself still stays video-URL-only (see "Room
keys" below); the audio track is *relayed room state*, not part of room
*identity*.

**Join-time race.** The client that *sets* the track sends `join` and
`audio` back-to-back on connect; the server can (and typically does)
compute its `joined` response before that `audio` message has arrived,
so the response may carry a stale (or absent) `room.audio` value from
*before* this client's own update. Applying it naively would immediately
overwrite the choice this client just made. Fixed with a one-shot
`audioSetLocally` flag (`index.html`): the `joined` handler only applies
`msg.audio` if this client didn't just set its own; any *later* `audio`
broadcast (a genuine post-join update from a peer) always applies
unconditionally, since there's no more ambiguity about ordering once both
clients are fully joined.

`AudioOverlay()` (`index.html`, next to `Html5Player`) mutes the real
`<video>` (`videoEl.muted = true` — one-way, no unmute path in v1) and
loads the alternate URL into a hidden `<audio id="altAudio">` element, reusing
`nativeHlsSupport`/`loadHlsLib` unchanged (both are element-agnostic —
`canPlayType` and hls.js's `attachMedia` work identically on `<audio>` and
`<video>`; hls.js's `capLevelToPlayerSize` option, the one setting that
reads a video element's size, defaults to `false` and is never configured
here, so it never engages for the audio-only instance).

A local `setInterval` (`AUDIO_SYNC_EVERY_MS = 300`) mirrors play/pause state
onto `altAudio` and nudges/hard-seeks it toward `player.time()` using the
same three-zone formula as `Html5Player.correct()` (nudge / hard-seek / snap
to 1×) — but with **separate, tighter constants**
(`AUDIO_NUDGE_MIN_S`/`AUDIO_HARD_SEEK_S=0.2`/`AUDIO_MAX_RATE_DELTA`) than the
network-sync ones. This is deliberate, not an oversight: network sync
tolerates up to 0.8 s because nobody compares two peers' screens
frame-for-frame, but lip-sync is perceptible well under 200 ms, and a local
hard-seek costs nothing (no round trip, no visible jank on a peer's screen)
— so there's no reason to be as conservative as the network-sync thresholds.

**Hard-seek grace period (`AUDIO_SEEK_GRACE_MS = 1500`).** A big jump — a
peer seeking, or a device joining mid-playback where `altAudio` starts fresh
at 0 while the video is already minutes in — needs a hard-seek, and the
alt track then has to buffer from that new position. Judging drift again
before that buffering settles sees the same large diff and hard-seeks
*again*, restarting the decoder near a segment boundary each time — audibly
a stutter/repeat ("my-my-my-my-my name is Tim"). `AudioOverlay` tracks
`lastJumpAt` (set on every hard-seek and every fresh `play()` attempt) and
skips further hard-seeks for `AUDIO_SEEK_GRACE_MS` after either, plus checks
`el.seeking` so a seek already in flight is never re-triggered mid-flight.
Steady-state nudging is untouched by this — it doesn't restart the decoder,
so there's no reason to gate it. This is why the bug only showed up on
joins/seeks and not on ordinary play/pause: normal playback rarely drifts
past `AUDIO_HARD_SEEK_S` at all, so the hard-seek path — the only one that
was seek-storming — was rarely exercised outside a jump.

**Autoplay-gesture coupling.** Once the video is muted, its own
`Html5Player.onBlocked()` path effectively stops firing (muted autoplay is
universally allowed) — all the real autoplay-blocking risk moves to
`altAudio.play()`, which is unmuted. The click-to-enable overlay logic was
extracted into a shared `showGestureOverlay(soundOnly)` (used by both
`wirePlayer`'s `onBlocked` and `AudioOverlay`'s blocked-play path, always
with `soundOnly=true` for the latter, since the video is by construction
never what's actually blocked once muted). The `#gestureBtn` click handler
also calls `audioOverlay.resync()` (hard-seek + play retry) alongside the
existing video `unblock()`, so one tap resolves both.

**Sharing.** `inviteLink()` appends `&audio=<encoded>` when the field is
set; `initFromHash()` reads it back, prefills `#audioInput`, and **unhides**
the toggle section — otherwise a recipient would have a filled-but-invisible
field and no idea an alternate track is active.

**Known limitations:**
- No way to unset or change the room's audio track once broadcast — there's
  no "clear" message, and each device's `videoEl.muted = true` is one-way
  for the life of the page load. Whoever sets it first (or most recently)
  wins for the whole room; fine for the intended use (one dub, decided once
  near the start of a session), but there's no negotiation or undo.
- No server-side validation of the URL beyond a length cap (`server.js`,
  2000 chars) — same trust model as the video link itself: the server never
  fetches it, each client's browser does, so a bad URL just fails to load
  locally (logged) rather than breaking anything server-side.
- Fullscreen already hides `#gestureOverlay` (see limitation below); with
  alt-audio active, a re-block (e.g. after the tab was backgrounded) during
  fullscreen has no visible way to resolve — a direct amplification of that
  existing gap, not a new one.

### YouTube support

**Drift strategy (deliberately different from html5).** YouTube can only
change speed in coarse steps (0.25/0.5/1/1.25/…) and slowing down is jarring,
so it uses a *single lever*: whoever is BEHIND speeds up to the smallest
available rate > 1 (usually 1.25×) to catch the peer; whoever is ahead just
holds at 1×. A local 250 ms ticker drops the catcher back to 1× the instant
it reaches the peer (no overshoot waiting for the 2 s report). Big gap
(> `YT_HARD_SEEK_S`) → one hard seek. No conductor role needed — the
antisymmetry of "behind catches, ahead holds" prevents mutual chasing.
YouTube has no native `seeked`/`waiting` events, so a 250 ms poll detects
user scrubs (abrupt currentTime jump) and **ads/stalls** (content time frozen
while we expect playback → reuses the synced `reason:"buffer"` pause: one
side stalls, both pause, press play to resume). Constants:
`YT_CATCHUP_MIN_S`, `YT_CATCHUP_STOP_S`, `YT_HARD_SEEK_S`, `YT_SEEK_JUMP_S`,
`YT_STALL_S`.

**Autoplay on the receiver (important — this bit us three times).** Browsers
allow a programmatic `seekTo()` without a user gesture but **block
programmatic play** on a player the viewer hasn't touched. Exact symptom:
"stop syncs, play only starts locally". Three defense layers, all needed:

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
when the engine believes we're paused. (Html5 keeps the simpler reactive path
— `el.play()` returns a rejecting promise, no misread.)

**Backward seeks (the "can only seek forward" bug).** A user scrub moves
`getCurrentTime()` the moment the drag lands, while the player is still
BUFFERING toward it — but the poll's jump detector originally only looked at
PLAYING/PAUSED states, so it absorbed the new position silently during the
BUFFERING tick. Backward jumps were never broadcast; drift correction ("behind
catches up") then dragged the seeker forward to the furthest player again.
Forward seeks appeared to work only because the same correction dragged the
*peer* forward. Fixes: (1) jump detection includes BUFFERING; (2) stale
in-flight drift reports are dropped in `onPeerReport` when
`msg.atServer < S.lastPlay.executeAt` (a report sampled before the current
play epoch describes the pre-seek position); (3) `seek()` calls `stopCatch()`
so a running 1.25× catch-up never keeps chasing the pre-seek target.

**Fall-in-line instead of restart.** A user play while the room is already
running (`S.lastPlay` set) means "let me in", not "restart everyone": the
client seeks to `lastPlay.mediaTime + elapsed` and does NOT broadcast. This is
also the Brave rescue path — pressing the player's own ▶ gives the iframe its
own activation (sound works from then on) and lands in sync without touching
the peer.

Not yet done: **playlist enumeration** (needs the Data API key, or reading
`getPlaylist()` off the IFrame player) — a playlist URL currently syncs just
the `v=` video. Room key for YouTube is `SHA-256("yt:{videoId}")`.

## WebSocket protocol (all messages JSON)

| Type | Direction | Payload | Notes |
|---|---|---|---|
| `ping` / `pong` | C→S / S→C | `t0`, → `t0, serverTime` | NTP-lite; client keeps offset of the lowest-RTT sample of 6, re-samples every 45 s |
| `join` | C→S | `room, name` | → `joined {selfId, peers, state, audio, serverTime}` |
| `peer-joined` / `peer-left` | S→C | `id, name` | |
| `play` | relay | `mediaTime, executeAt` | executeAt is **server time**; server stores as room state |
| `pause` | relay | `mediaTime, reason?` | `reason:"buffer"` = auto-pause from a stalling client |
| `seek` | relay | `mediaTime, paused` | only sent while paused (seek-while-playing becomes a `play`) |
| `load` | relay | `item` | episode index switch |
| `audio` | relay | `url` | alternate audio track (direct/HLS only, see above); stored as `room.audio`, capped at 2000 chars server-side |
| `report` | relay | `mediaTime, atServer, playing` | drift report every 2 s while playing |
| `ready` | relay | — | **reserved, unused**: hook for future auto-resume after buffering |

The server relays and stamps `from:{id,name}` + `serverTime`; it keeps only
`room.state = {item, paused, mediaTime, stateAt}` and `room.audio` (a bare
URL string or `null`) so late joiners can catch up. Empty rooms are deleted;
dead sockets reaped via ping every 30 s.

## Sync design decisions (the important part)

1. **Nobody plays "now".** A play request means "start media time M when the
   server clock reads T" (T = now + 500 ms lead). Both clients convert T to
   local time via their measured clock offset → latency asymmetry cancels.
   Even the person who pressed play waits for T (their click is intercepted:
   `play` event → immediate squelched pause → scheduled shared play).
2. **Pause is a re-sync.** The initiator's exact `currentTime` travels with
   the pause; everyone (receiver AND initiator stays where they were) sits at
   that timestamp — an exact shared position instead of an estimated one.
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

## Room keys

`SHA-256("{provider}:{kind}:{id}")`, hex, first 12 chars — computed
client-side with `crypto.subtle`. Same link ⇒ same room, no key exchange.
Invite link encodes the source URL in the fragment: `…/#src=<encoded url>`.

Note: `crypto.subtle` requires a secure context — `localhost` counts, plain
`http://` on a LAN IP does not.

## Known limitations / next steps (roughly prioritized)

1. **Auto-resume after buffering** — stalled client sends `ready` when
   `canplaythrough` fires; conductor issues a scheduled play. Protocol slot
   already reserved.
2. **Real-world drift tuning** — the constants (`REPORT_EVERY=2000`,
   `NUDGE_MIN_S=0.025`, `HARD_SEEK_S=0.8`, `MAX_RATE_DELTA=0.05`,
   `PLAY_LEAD_MS=500`) are sensible first guesses; tune against a real
   long-distance connection using the sync meter + session log.
3. **Fullscreen** — native control fullscreens only the `<video>`, so the
   gesture overlay/meter aren't visible in fullscreen. Rarely matters
   (overlay only appears on join). Fix if desired: custom fullscreen button
   on `.screenbox`.
4. **Reconnect catch-up** — on WS reconnect the client re-joins and gets room
   state, but if a video was mid-play the catch-up goes through
   `applyRoomState`; test this path with a real network drop.
5. **Scrub-spam** — dragging the timeline while paused fires many `seek`
   broadcasts. Harmless for a couple of viewers; debounce if it ever matters.
6. **No persistence/auth** — rooms are ephemeral and anyone who knows the
   link can join. Fine for its purpose; add a shared secret to the hash input
   if the room key should not be derivable from the link alone.
7. **Subtitles** — pixeldrain serves raw files, so external `.srt`/`.vtt`
   could be loaded as a `<track>` (would need srt→vtt conversion client-side).
8. **YouTube playlists** — see "Not yet done" above.

## Conventions for future changes

- Zero-build vanilla JS. Shared, UI-free logic belongs in `sync-core.js`;
  each page's own `<script>` should stay focused on its DOM and adapters.
  Keep any single file from growing past ~1200 lines — split further
  (another plain `<script src="…">`, no bundler) rather than let one file
  sprawl.
- Only runtime dependency: `ws`. Prefer it stays that way — third-party
  client libraries (YouTube IFrame API, `hls.js`) are lazy-loaded from a CDN
  instead, never added to `package.json`.
- All timing math in **server time**; convert at the edges via `srvNow()`.
- After protocol changes, extend `test-sync.js` and keep it green.
- A new page that joins a room (like `remote.html`) doesn't need server
  changes — `server.js` relays messages to every client in a room regardless
  of role. Only add server-side awareness of "kind of client" if a feature
  genuinely needs it (e.g. excluding non-reporting clients from conductor
  election, see "Remote control" above) — don't add it preemptively.
