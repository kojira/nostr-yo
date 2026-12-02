# napplet variant — verification report (e2408 / e2411, 2026-12-02)

## Sources checked (evidence, not instructions)
Fetched 2026-12-02: napplet.run getting-started, concepts, nip-5d, NAP pages (identity, outbox,
resource, storage, relay), packages (sdk, vite-plugin, cli, conformance-cli); `@napplet/cli`
README (github napplet/web main); `@kehto/paja@0.41.0` README; napplet-soy README,
docs/PUBLISHING.md, docs/IDENTITY.md, docs/QUICK-VIBE.md. APIs were then confirmed against
installed type definitions (`@napplet/core@0.45.0` `IdentityApi`, `OutboxApi`, `ResourceApi`)
and, for publish routing, Paja's shipped `browser-host.js` (`resolvePublishTargets`).

Confirmed vs. the earlier summary: no `window.nostr`, no direct WebSocket/fetch/localStorage,
`allow-scripts` only; identity is read-only (`getPublicKey`, `onChanged`, `getFollows`);
outbox does query/subscribe/publish (shell signs) + `resolveRelays`; bytes via `resource`;
single-file Vite plugin, kind 35129, `x` = sha256 of `index.html`.
New/different: (1) Paja `outbox.publish` default `toOutbox: true` fails with
"relay list unavailable" when the user has no NIP-65 list, and `toInboxes` makes recipient
relay lists *required* → napplet now resolves the plan first and only uses them when present.
(2) Paja asks twice per Yo (sign, then publish). (3) `resource` is withheld in live dev-server
mode (letter avatars there). (4) `napplet deploy --dry-run` builds **signed** manifest events.

## Results
| Check | Result | Real or mock |
|---|---|---|
| Web variant `tsc`, `pnpm test` | pass, 27/27 | node:test, throwaway keys |
| Web variant files | no tracked file changed (`git status`: only new `napplet/`, `scripts/paja-verify-napplet.mjs`, this dir) | — |
| napplet `tsc --noEmit` | pass | — |
| napplet controller tests | 11/11 | MOCK shell port, throwaway keys |
| napplet build | single-file `dist/index.html`, sha256 `81b2849f…7beb`, reproducible on rebuild; manifest template unsigned (no `sig`, no `VITE_DEV_PRIVKEY_HEX`) | — |
| `napplet-conformance@0.7.8 ./dist` | CONFORMANT, 8 pass / 0 fail / 6 skip (manifest checks skipped: no signed event, by design) — `conformance.txt` | reference mock shell, headless Chromium |
| Paja browser run | **20/20** — `paja/result.json`, `paja/log.txt`, screenshots | REAL Paja 0.41.0 shell + sandbox + identity/outbox services + Paja confirmation dialogs + Paja **Dev signer** (ephemeral in-memory key). MOCK: relay (local ws://127.0.0.1, Paja's only relay), other users' events (throwaway keys). Test build used relay hints = mock relay (not the production artifact). |
| `pnpm audit` (napplet) | no known vulnerabilities | — |
| New deps age | all ≥ 7 days (`dependency-ages.txt`); installed under `minimumReleaseAge: 10080` | — |

Paja checks covered: boot signed-out with shell hint (no own login), sandbox flags, no
`window.nostr`/localStorage, None→Dev identity change without reload, stored + live receive,
sender name from kind 0, forged event rejected, npub recipient with name, send (exact tags incl.
recipient latest kind 0 id + relay hint), sent history, re-Yo from history, Yo back to verified
author, shell denial → error and no history, Dev→None clears state.

NOT verified: a real NIP-07 extension or NIP-46 signer inside Paja; public relays; other
shells (Amethyst, noStrudel, Grimoire, napplet.soy, Hypergolic); `resource` avatars in a
real shell (only the snapshot/static path provides it); cross-visibility with the Web variant
on production relays (by construction the same events/relays, not run live).

## Unresolved host compatibility
- Publish routing depends on the shell's `outbox.publish` options; validated only against Paja.
- Paja's default relay pool is public relays; the Web variant's relays are passed as hints and
  are subject to each shell's relay policy (may be ignored) → Yo sent from the Web app to
  `r.kojira.io` etc. may not be visible in a shell that does not honor hints, and vice versa.
- Follows rely on `identity.getFollows` or reading kind 3 through outbox.
- `resource` absent → letter avatars only.

## Publishing identity / permission needed (not done)
- Which pubkey publishes the kind 35129 `d=nostr-yo` manifest (becomes the napplet author
  identity; shell grants bind to it), target relays and Blossom servers.
- Owner approval for signing, Blossom upload and relay publication.

## e2411: NIP-07 publishing investigation (investigation only, nothing signed)
Question: is there an official/existing browser publishing UI that signs napplet deploys with NIP-07?

Findings:
1. **`napplet` CLI (official, napplet.run)**: signer inputs are `--sec <hex|nsec|nbunksec|bunker://>`,
   `--prompt-sec`, `keys store` (local keystore), `keys connect` (NIP-46). The CLI README and
   docs mention no NIP-07/browser-extension signer. → **No NIP-07.**
2. **napplet.run site / apps / conformance**: viewer, store listing and conformance runtime; no
   publish/deploy UI found in the fetched pages.
3. **Kehto Paja (developer shell)**: has a NIP-07 signer button, but it signs events requested by
   napplets (and NAP-UPLOAD Blossom auth). It is not a deploy/manifest publishing UI.
4. **napplet.soy / soyLI (third-party, linked from napplet.run)**: `soyli publish` CLI uses local
   key or NIP-46. Its **experimental, local-only "Quick Vibe" studio** Publish dialog "requests
   signatures through the shell's existing account picker … (extension, remote signer or
   browser-held key)", i.e. NIP-07 is supported there. But it is a soyLI project workflow
   (NIP-34 Git/GRASP source publication, journal, its own relays/Blossom), local beta, and not
   an official napplet.run tool; adopting it means adopting soyLI's project layout and public
   source publication. Not evaluated hands-on.

Conclusion: **no official browser publication UI with NIP-07 exists** (as of the fetched docs).

Minimum feasible alternatives (not implemented; owner to choose):
- **A. Local single-page signer bridge (smallest):** take the CLI's/plugin's unsigned
  kind 35129 template (`dist/.nip5a-manifest.json` already has `d`, `x`, `R/O`, content) plus
  `["client","napplet.run"]`, open a local page that calls `window.nostr.signEvent` for (1) the
  BUD-02 kind 24242 Blossom upload auth and (2) the manifest, upload `index.html` with
  `fetch PUT /upload`, then publish the manifest to chosen relays. ~1 small HTML file; must
  re-verify returned signatures/hashes as the Web app already does.
- **B. NIP-07 key unchanged, CLI via NIP-46 bridge:** use a NIP-46 bunker that fronts the same
  key (e.g. the owner's existing signer app if it offers bunker mode); keeps the official CLI
  path, no new code, but is NIP-46 at the transport level.
- **C. soyLI Quick Vibe studio** (third-party, experimental, larger workflow) as above.

## e2412: local NIP-07 publisher (`napplet/publish/`, localhost only)
| Check | Result | Real or mock |
|---|---|---|
| napplet `tsc --noEmit` (now includes `publish/`) | pass | — |
| napplet unit tests | 16/16 (11 controller + 5 publisher plan/check) | throwaway keys |
| build | `dist/index.html` sha256 `81b2849f…7beb` (unchanged from e2408) | — |
| browser run `scripts/publish-verify-napplet.mjs` | **16/16** — `publisher/result.json`, screenshots | REAL: publisher server + page in headless Chrome. MOCK: `window.nostr` (throwaway key), Blossom server, relay — all on 127.0.0.1 |

Covered: 127.0.0.1-only listen, non-local Host → 403; nothing called on load; buttons locked until
review + confirmation; non-https remote Blossom rejected; review shows publisher, kind 24242 and
kind 35129 JSON and destinations; ①→④ each happen only on their click (sign auth, PUT with
`Authorization: Nostr …` + `X-SHA-256`, sign manifest, relay `OK`); editing destinations discards
signed data; a signer that alters tags is rejected before any upload.

NOT verified: a real NIP-07 extension (popup UX, extension-specific behavior), real Blossom
servers (CORS, BUD-02 auth acceptance, size limits), real relays, discovery of the published
manifest by shells. Nothing was signed with a real key; nothing was uploaded or published.
