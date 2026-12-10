# KlickyMart zero-server client

A static Family Task Board and store directory. It verifies Nostr events in the browser with `@klickymart/protocol` and talks only to the relays you choose. It does not call `klickymart.com` APIs, does not take an nsec, and does not hold funds or files.

## Run locally (one command)

```sh
python3 -m http.server -d client/dist
```

Open `http://127.0.0.1:8000/`. Build first if `client/dist` is missing:

```sh
npm run build --prefix client
```

## GitHub Pages

1. `npm run build --prefix client`
2. Publish the `client/dist` directory (repository site from `/docs` is not required; a project site can use `client/dist` as the Pages artifact).
3. Relative URLs (`app.js`, `styles.css`, `sw.js`) keep the app working under `/` or a project subpath. Do not add a CDN script tag.

## Private family relay + this client

Family tasks stay on a relay you control. Public Mode never shares a pool with Private / Family Mode: switching modes replaces the relay list, so a Task Board publish cannot cross-post to `wss://relay.klickymart.com`, `wss://nos.lol`, or `wss://relay.primal.net`.

1. Run strfry bound to loopback, as in `docs/MIRROR.md` (`ws://127.0.0.1:7777` is the example).
2. Serve this client with the command above, or open the mirror at `https://klickymart.com/client/`.
3. Choose **Private / Family Mode**, paste `ws://127.0.0.1:7777` or `wss://home-relay.example.ts.net`, and apply. A `ws://` loopback, LAN, or Tailscale URL shows a non-TLS badge. `ws://` to the public internet is rejected.
4. Sign with a browser extension (NIP-07) or a `bunker://` remote signer (NIP-46). The bunker secret and the client's ephemeral key stay in page memory and are cleared on sign-out and page unload. They are not written to `localStorage`, `sessionStorage`, or the service worker cache.
5. Create a Task Board (`30420`), Post Task (`420`), Mark Done (`421`), then Approve & Mark Paid (`422`). Re-post Task mints a fresh `420` from an existing task in one click. There is no nsec field and no file upload.

While any public relay is active, the Family Task Board shows a persistent warning: do not post kids' real names, home addresses, or household schedules there.
