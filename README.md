# Gleichtakt

Watch **pixeldrain** videos or **YouTube** videos in sync with a friend. Play,
pause, and seek are mirrored between browsers with drift correction. Just paste
a `pixeldrain.net/l/…` / `/u/…` link or a `youtube.com/watch?v=…` (or `youtu.be/…`)
link — the same link puts you both in the same room.

## Test it locally (solo)

```bash
npm install
node server.js
```

Open **http://localhost:8080** in **two browser windows**:

1. Paste the same pixeldrain link in both (e.g. `https://pixeldrain.net/l/phsTwRmF#item=0`)
2. Enter a different name in each, click **Load & join room**
3. Mute one tab 🔇
4. Play / pause / scrub in one window — the other follows.
   The film-strip meter under the video shows your live offset in ms.

Same link ⇒ same room (SHA-256 of the link), so no key exchange needed.
Alternatively use **Copy invite link** and open it in the second window.

Optional protocol check: `node test-sync.js` (should print 12/12 passed).

## Deploy on your server

```bash
docker compose up -d --build      # listens on host port 8090
```

nginx (subpath, e.g. `tkroeger.com/gleichtakt/`) — don't forget the
WebSocket upgrade headers:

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

HTTPS on the site → the client uses `wss://` automatically.

For architecture, protocol details, and next steps see **MIGRATION.md**.