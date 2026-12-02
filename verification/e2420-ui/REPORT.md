# e2420 UI: compact icon-first Yo! + ja/en

What changed (Web + napplet, shared `src/i18n.ts`, `src/icons.ts`):
- Main view is "Yo!" + avatars: inbox/sent tabs are icons (aria-label/title = 届いた Yo / Received Yo, 送った Yo / Sent Yo), row buttons are icon + "Yo!" (reply / again) with full accessible names, "Yo! を送る" heading removed, header shows only the account avatar (name kept as sr-only + title).
- All remaining strings, errors, signer states, relay messages and aria-labels are ja/en. Language = `navigator.languages` (ja* → ja, else en); small EN/JA toggle in the header (Web remembers it in `nostr-yo:lang`; napplet has no storage, toggle is per page).
- Sign prompt now names the recipient and content: 「拡張で署名してください（宛先: NAME・内容: Yo!）…」/ "Sign in your extension (to: NAME, content: Yo!)…" (napplet: shell approve prompt likewise). The big Yo! button's aria-label names the selected recipient.
- Unchanged: event format, strict signed-event check, account re-check before signing, account-switch abort, send-history rules, napplet shell transport.

Verification (local only; mock NIP-07 / Paja Dev signer, local mock relay, throwaway keys; nothing signed with a real key, nothing uploaded/published):
- typecheck: Web + napplet OK
- unit: Web 31/31 (incl. new i18n tests), napplet 16/16
- browser (headless Chrome, 390x844, Accept-Language): `web-ja` 19/19, `web-en` 19/19 (`scripts/browser-verify-e2420-ui.mjs`)
- Paja (napplet, Chrome --lang): `napplet-ja` 20/20, `napplet-en` 20/20 (`scripts/paja-verify-napplet.mjs`, assertions accept ja/en)
- napplet-conformance: CONFORMANT (8 passed, 6 skipped)

Not checked: real NIP-07 extensions, iOS Safari/WebKit, screen reader output, public deployment.
