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
