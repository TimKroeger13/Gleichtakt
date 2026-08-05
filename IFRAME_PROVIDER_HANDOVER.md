# Handover: Add a new iframe-embedded provider to Gleichtakt

You are being handed a scoped task on an existing project. You are **not**
starting from zero — read this whole document before touching code, it
contains a documented failed attempt at exactly this task and why it likely
failed.

## What this project is

Gleichtakt is a watch-together tool: two browsers open the same link, land in
the same "room" (derived from a SHA-256 hash of the link, no key exchange),
and play/pause/seek are mirrored between them with drift correction so both
sides see the same frame within ~tens of ms. It currently supports pixeldrain
(direct `<video>` streaming), YouTube (IFrame API), and direct/HLS video
URLs. Zero build step — the full-viewer frontend is `public/index.html`
(HTML+CSS+vanilla JS), with UI-free shared logic (link parsing, room keys,
WebSocket client, orchestration) factored into `public/sync-core.js` and
also used by the separate `public/remote.html` control page. Backend is
`server.js`, a plain Node `http` server plus a `ws` WebSocket relay — no
framework, `ws` is the only dependency.

Full architecture, the WebSocket protocol table, and the sync algorithm are
documented in `ARCHITECTURE.md` — read that before writing any sync-related
code. This document only covers what's specific to **adding a new embedded
source**.

## Your task

Add support for a new video source that gets embedded via `<iframe>` — i.e.
a third-party site that isn't pixeldrain or YouTube. The specific target
site should come from your task prompt; if it wasn't given to you, **ask the
user which site before implementing anything** — the correct approach
depends entirely on what that site's embed exposes (see below).

## Read this first: the previous attempt was reverted

Commit `d8cd21d` ("Add Filmo page iframe embedding support") added exactly
this kind of feature for `filmo.to` and was fully reverted one commit later
(`d517ce5`, message just "revert"). The revert message doesn't explain why,
but reading the diff makes the likely reason obvious — treat this as the
one thing you must not repeat:

The commit added an `IframePlayer(el)` adapter that satisfies the adapter
interface *syntactically* but not *functionally*:

```js
time() { return 0; },
duration() { return 0; },
paused() { return true; },
setRate() {}, play() {}, pause() {}, seek() {},
```

Every method the sync engine depends on is a stub. `startSession()` then
explicitly disabled sync for this provider (`if (ref.provider !== "filmo")
connect(); else status("Filmo embedding loaded. Sync is not available for
this source.")`). So the shipped feature was: paste a filmo.to link, get an
iframe, and get told synchronization simply doesn't work. That defeats the
product's entire purpose — Gleichtakt exists to keep two viewers in sync,
not to be a link-sharing page. That's almost certainly why it was reverted.

**The root cause isn't that the code was sloppy — it's a real technical
wall**: a bare cross-origin `<iframe src="https://someothersite.com/...">`
gives you no way to read its playback time, no way to know if it's playing,
and no way to call play/pause/seek on it. The DOM's same-origin policy
blocks all of that unless the embedded site *deliberately* exposes a control
channel.

## Two honest paths — pick based on what the target site actually offers

**Path A — the site has a real embed API.** Some sites expose a
`postMessage`-based JS API for their embeds (YouTube's IFrame API and
Vimeo's Player SDK are the two common examples). If your target site has
one, this is a real "third provider" and should be built the same way
YouTube was: a full adapter (`time()/duration()/paused()/ready()/setRate()/
play()/pause()/seek()/load()/whenReady()/correct()`) implementing the same
contract `Html5Player` and `createYouTubePlayer` do in `public/index.html`
(search for `PLAYER ADAPTERS`). Check the
site's API docs for how it reports current time and state changes, and
expect the same class of gotchas YouTube had (autoplay blocking, no native
`seeked` event, coarse rate control) — ARCHITECTURE.md's "YouTube support"
section documents all of those and the fixes, in detail, so you don't
rediscover them the hard way.

**Path B — the site is a bare, unscriptable embed** (most sites — no
control API, e.g. what filmo.to turned out to be). In this case do **not**
pretend to offer sync — that's the exact mistake to avoid. Options, roughly
in order of preference:
1. Say so up front and flag it to the user before implementing — a
   no-sync "provider" may not be a feature worth having in this app at all;
   confirm scope before writing code, don't decide silently.
2. If the user still wants it, make the degraded mode honest and visible in
   the UI from the moment the link is pasted (not just after loading) —
   e.g. a persistent notice that this source is watch-independently, not
   watch-together, so nobody joins expecting sync and is surprised.
3. Do not touch the WebSocket protocol or claim `connect()`/room presence
   for a source that can't act on play/pause/seek messages — peers list and
   the sync meter should not imply capabilities that don't exist.

## Where to make changes (if you proceed)

These are the exact touchpoints the YouTube and (reverted) Filmo diffs both
had to change — use them as your checklist. Most parsing/state logic now
lives in `public/sync-core.js` (shared with `remote.html`); DOM/adapter code
stays in `public/index.html`:

- **CSS** (`index.html`): a wrapper `div` + `.on` visibility toggle, same
  pattern as `#ytwrap`/`#ytwrap.on`.
- **Markup** (`index.html`): a new wrapper element inside `.screenbox`,
  alongside `#video` and `#ytwrap`.
- **`srcInput` placeholder** (`index.html`) and the "doesn't look like a ...
  link" error message in `startSession()`.
- **A `parseX(u)` function** (`sync-core.js`, see `parseYouTube`/
  `parsePixeldrain`) returning `{ provider, kind, id, item }`, chained into
  `parseSource()`.
- **`sourceForItem(i)`** (`sync-core.js`) — how to build the thing the
  adapter's `load()` receives.
- **`loadMetadata(ref)`** (`sync-core.js`) — populate `S.files` and
  `document.title`.
- **`computeRoomKey(ref)`** (`sync-core.js`) — extend the canonical string
  switch (`provider:kind:id` pattern) so room keys stay stable and unique
  per provider.
- **`startSession()`** (`index.html`) — branch that constructs your adapter
  and calls `wirePlayer(...)`.
- **The adapter itself** (`index.html`) — full implementation for Path A,
  honestly degraded stub for Path B (and if B, make sure `wirePlayer`'s
  callbacks are never wired to fire misleading events). Note that
  `remote.html`'s `HeadlessPlayer` is a legitimate *no-DOM* adapter, but it's
  fully functional (it drives real play/pause/seek broadcasts) — it is not
  an example of the "syntactically satisfies the interface but does nothing"
  anti-pattern this document warns against; don't cite it as precedent for a
  Path B stub.

## Verifying you didn't break anything

```bash
npm install
node server.js          # → http://localhost:8080
node test-sync.js       # protocol integration test — must stay 12/12
```
If you didn't change the WebSocket message shapes, `test-sync.js` should
pass unmodified — it tests the relay protocol, not the player adapters. If
you *did* change protocol messages, extend the test to cover it (see
ARCHITECTURE.md's closing convention: "After protocol changes, extend
test-sync.js and keep it green").

Manual check: open http://localhost:8080 in two windows, paste the new
link in both, join, and confirm the actual behavior matches what you told
the user it would do (real sync for Path A; clearly-labeled no-sync for
Path B) — don't just confirm the iframe renders.

## Conventions to respect (from ARCHITECTURE.md, still current)

- Zero-build vanilla JS; keep any one file under ~1200 lines — split further
  (another plain `<script src="…">`, no bundler) rather than let one sprawl,
  same reasoning that produced the `sync-core.js` split.
- `ws` stays the only runtime dependency — don't add packages for this.
- Any new server-side proxy route (metadata, oEmbed-style lookups, etc.)
  must strictly validate its path parameter like the existing
  `/api/pixeldrain/*` and `/api/youtube/oembed/:id` routes do (regex-anchored
  ID pattern, no free-form path segments).
- All timing math is in **server time**; convert at the edges via
  `srvNow()`. Don't introduce a second time source.
