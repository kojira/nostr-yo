# nostr-yo — napplet variant (NIP-5D)

A second front end for the same Yo protocol ([../SPEC.md](../SPEC.md)). The Web/GitHub Pages
app in `../src` + `../web` is **unchanged**; this directory only adds a napplet build that
runs inside a NIP-5D shell (sandboxed iframe, `allow-scripts` only).

Status: alpha, **not published**. No manifest has been signed, nothing uploaded, no
`napplet deploy` (including `--dry-run`, which signs) has been run. See "Publishing" below.

## What is shared vs. different

| | Web variant | Napplet variant |
|---|---|---|
| Yo event / validation | `../src/yo.ts` | same file, imported unchanged |
| Follows / profile parsing / search | `../src/follows.ts` | same file |
| Account | NIP-07 login, remembered pubkey, logout | shell user via NAP-IDENTITY (`getPublicKey`, `onChanged`); no login/logout UI |
| Signing | `window.nostr.signEvent` + strict check | shell signs in `outbox.publish`; returned event gets the same strict check (`checkSignedYo`) before it enters the sent history |
| Relays | own WebSocket pool, user-editable list | shell `outbox.query/subscribe/publish`; Web default relays passed only as *hints*; no relay UI |
| Follows | own kind 3 query | `identity.getFollows`, fallback to own kind 3 via `outbox.query` |
| Avatars | `<img src=https://…>` | bytes via optional NAP-RESOURCE (`resource.bytes`) → `blob:`; letter avatar otherwise |
| Storage | `localStorage` | none needed |

Kept behaviour: kind 7 `:yo:` to the recipient's newest *verified* kind 0, tags
`e`(id, relay hint, recipient) / `p` / `k=0` / `emoji yo https://kojira.github.io/nostr-yo/yo.png` / `t=yo`;
receive rules 1–6 (any https emoji URL, never fetched; `t` neither required nor sufficient);
Yo back = verified author; re-Yo = single verified `p` of my own verified Yo; sent history
shows only signed events read back or accepted by the shell and identical to the request;
follow search by name/npub with avatar; account change resets all account state.

Publish routing (`src/controller.ts` `publishRoute`): `toOutbox` only when the shell has my
NIP-65 list; recipient's NIP-65 read relays plus the Web variant's relays as candidate
`relays` (not "required"), so a recipient without a relay list does not block the Yo.

## Commands

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm typecheck
corepack pnpm test          # controller unit tests against a MOCK shell (throwaway keys)
corepack pnpm build         # -> dist/index.html (single file) + dist/.nip5a-manifest.json (UNSIGNED template)
corepack pnpm conformance   # napplet-conformance (headless Chromium; needs `playwright install --only-shell chromium` once)
```

### Developer preview in Paja (Kehto developer shell)

```sh
corepack pnpm dev           # live Vite dev server inside Paja (HMR), http://127.0.0.1:5197
corepack pnpm paja:dist     # built dist/index.html via vite preview inside Paja
```

In Paja: Signer → **Dev** (ephemeral in-memory key) or **NIP-07** (your browser extension).
Paja asks "Sign this Nostr event?" and then "Publish this Nostr event?" for every Yo.
Note: Paja defaults to **live public relays** (damus, nos.lol, primal, snort); with a real
NIP-07 key, approving publishes a real Yo. For a no-network check use
`node ../scripts/paja-verify-napplet.mjs node_modules/.bin/kehto ../verification/napplet/paja`
(local mock relay, Dev signer).

## Publishing (not done — needs owner decision)

- Artifact: `dist/index.html`, d-tag `nostr-yo`, kind 35129, `R identity`, `R outbox`, `O resource`.
- The publisher's pubkey becomes the napplet's author identity (shell grants are bound to
  it). Decide which key publishes and which relays / Blossom servers to use.
- Official tooling (`napplet deploy`) signs with a local key (`--sec`/`--prompt-sec`/keystore)
  or NIP-46; it has no NIP-07 path. `napplet deploy --dry-run` *also builds signed manifest
  events*, so it was not run. See `../verification/napplet/REPORT.md` for the NIP-07 investigation.

## Local NIP-07 publisher (e2412, localhost only — not run against real servers)

`publish/` is a small page for publishing this napplet with a **NIP-07 browser extension**
(option A of the e2411 investigation). It is a developer tool for this machine only; it is
not part of the napplet artifact and is not deployed with the Web variant.

```sh
corepack pnpm build        # dist/index.html + unsigned dist/.nip5a-manifest.json
corepack pnpm publisher    # http://127.0.0.1:5199/  (bound to 127.0.0.1, non-local Host -> 403)
```

Open the URL in the browser where your NIP-07 extension is installed, then:
1. Check **1. 公開する成果物** (sha256 is recomputed in the page and must equal the template's `x`).
2. Enter **Blossom servers** (`https://`) and **relays** (`wss://`). (`http`/`ws` are accepted only for 127.0.0.1/localhost test servers.)
3. **公開鍵を取得** — `getPublicKey` only; this pubkey becomes the napplet author identity.
4. **署名内容を表示** — shows the exact JSON of every event to be signed and every destination; tick the confirmation box.
5. Buttons, one explicit click each: ① sign kind 24242 upload auth (one per server, `t=upload`, `x=<sha256>`, 10 min `expiration`, `server=<host>`) → ② `PUT <server>/upload` (all servers must succeed and return the same sha256) → ③ sign kind 35129 registration (plugin template `d/x/title/source/R/O` + `server` tags) → ④ send to relays (shows per-relay `OK`).

Safety properties: nothing is signed, uploaded or sent on load or on review; each returned
signature is verified and must match the request exactly (pubkey, kind, created_at, tags,
content) or the step fails; editing destinations or changing the pubkey discards the
confirmation and all signed data. The server holds no keys and does no network I/O
besides serving local files.

"Localhost only" prevents accidental use as a public signing page (127.0.0.1 bind + Host
check + strict CSP). It is **not copy protection**: the page, artifact and manifest are
ordinary files that anyone with the repository can read, copy or serve elsewhere.

Checks: `corepack pnpm test` (includes `test/publish.test.ts`), and a no-network browser
run `node ../scripts/publish-verify-napplet.mjs ../verification/napplet/publisher`
(mock NIP-07 with a throwaway key, mock Blossom and mock relay on 127.0.0.1).
