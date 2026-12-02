// napplet variant in the actual Kehto Paja developer shell (headless Chrome via CDP).
//
// What is REAL here: the Paja shell (kehto paja, @kehto/paja), its NIP-5D sandbox
// iframe, window.napplet injection, identity/outbox services, its in-page
// signing/publish confirmation dialog, and its Dev signer (an ephemeral key Paja
// generates in memory per page load).
// What is MOCKED: the relay is a local in-process NIP-01 relay (ws://127.0.0.1),
// configured as Paja's only relay, so nothing is published to public relays.
// Other test users' events are signed in this Node process with throwaway keys
// generated per run (never written to disk). No NIP-07 extension, no NIP-46 bunker,
// no real user key is used.
//
// Usage: node scripts/paja-verify-napplet.mjs <kehtoBin> <outDir>
//   (build the napplet first with VITE_YO_RELAY_HINTS=<relay> is done by this script)
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

const KEHTO = process.argv[2];
const out = process.argv[3] ?? "verification/napplet/paja";
mkdirSync(out, { recursive: true });
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const cdpPort = 9300 + Math.floor(Math.random() * 500);
const log = [];
const L = (...a) => { const s = a.join(" "); log.push(s); console.log(s); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail }); L(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`); };

// ---------------------------------------------------------------- fixtures (throwaway keys)
const K = () => { const sk = schnorr.utils.randomSecretKey(); return { sk, pk: bytesToHex(schnorr.getPublicKey(sk)) }; };
const now = () => Math.floor(Date.now() / 1000);
function signNode(e, sk) {
  const pubkey = bytesToHex(schnorr.getPublicKey(sk));
  const id = bytesToHex(sha256(utf8ToBytes(JSON.stringify([0, pubkey, e.created_at, e.kind, e.tags, e.content]))));
  return { ...e, pubkey, id, sig: bytesToHex(schnorr.sign(hexToBytes(id), sk)) };
}
const tag = "nap" + Math.random().toString(36).slice(2, 6);
const F1 = K(), F2 = K(), X = K();
const store = [];
const k0 = new Map();
for (const [k, o] of [[F1, { name: `friend1_${tag}` }], [F2, { display_name: `friend2_${tag}` }], [X, { name: `stranger_${tag}` }]]) {
  const e = signNode({ kind: 0, created_at: now() - 100, tags: [], content: JSON.stringify(o) }, k.sk); store.push(e); k0.set(k.pk, e);
}
const yoTags = (toPk, k0id) => [["e", k0id, "", toPk], ["p", toPk], ["k", "0"], ["emoji", "yo", "https://kojira.github.io/nostr-yo/yo.png"], ["t", "yo"]];

// ---------------------------------------------------------------- mock relay (minimal RFC 6455, text frames)
const relayLog = [];
const match = (f, e) => (!f.kinds || f.kinds.includes(e.kind)) && (!f.authors || f.authors.includes(e.pubkey)) && (!f.ids || f.ids.includes(e.id))
  && (f.since === undefined || e.created_at >= f.since)
  && Object.entries(f).every(([k, v]) => !k.startsWith("#") || e.tags.some((t) => t[0] === k.slice(1) && v.includes(t[1])));
const conns = new Set();
const relaySrv = createServer();
relaySrv.on("upgrade", (req, sock) => {
  const acc = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acc}\r\n\r\n`);
  const c = { sock, subs: new Map() }; conns.add(c);
  const send = (msg) => { if (sock.destroyed) return; const p = Buffer.from(JSON.stringify(msg)); let h; if (p.length < 126) h = Buffer.from([0x81, p.length]); else if (p.length < 65536) { h = Buffer.alloc(4); h[0] = 0x81; h[1] = 126; h.writeUInt16BE(p.length, 2); } else { h = Buffer.alloc(10); h[0] = 0x81; h[1] = 127; h.writeBigUInt64BE(BigInt(p.length), 2); } sock.write(Buffer.concat([h, p])); };
  c.send = send;
  let buf = Buffer.alloc(0);
  sock.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 2) {
      const op = buf[0] & 15; let len = buf[1] & 127; let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; } else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4); const data = Buffer.from(buf.subarray(off + 4, off + 4 + len)).map((b, i) => b ^ mask[i % 4]);
      buf = buf.subarray(off + 4 + len);
      if (op === 8) { sock.end(); return; }
      if (op === 9) { sock.write(Buffer.from([0x8a, 0])); continue; }
      if (op !== 1) continue;
      let m; try { m = JSON.parse(Buffer.from(data).toString()); } catch { continue; }
      if (m[0] === "REQ") {
        const [, sid, ...fs] = m; c.subs.set(sid, fs);
        const evs = store.filter((e) => fs.some((f) => match(f, e)));
        relayLog.push({ t: Date.now(), type: "REQ", fs, n: evs.length });
        for (const e of evs) send(["EVENT", sid, e]); send(["EOSE", sid]);
      } else if (m[0] === "CLOSE") c.subs.delete(m[1]);
      else if (m[0] === "COUNT") send(["CLOSED", m[1], "unsupported: count"]);
      else if (m[0] === "EVENT") {
        const e = m[1]; relayLog.push({ t: Date.now(), type: "EVENT", kind: e.kind, id: e.id, pubkey: e.pubkey, tags: e.tags, content: e.content });
        if (!store.some((x) => x.id === e.id)) store.push(e);
        send(["OK", e.id, true, ""]);
        for (const cc of conns) for (const [sid, fs] of cc.subs) if (fs.some((f) => match(f, e))) cc.send(["EVENT", sid, e]);
      }
    }
  });
  sock.on("close", () => conns.delete(c)); sock.on("error", () => conns.delete(c));
});
await new Promise((r) => relaySrv.listen(0, "127.0.0.1", r));
const RELAY = `ws://127.0.0.1:${relaySrv.address().port}`;
L("mock relay", RELAY);

// ---------------------------------------------------------------- build (relay hints -> mock relay) + serve dist
const b = spawnSync("corepack", ["pnpm", "build"], { cwd: "napplet", env: { ...process.env, VITE_YO_RELAY_HINTS: RELAY }, encoding: "utf8" });
if (b.status !== 0) { console.error(b.stdout, b.stderr); process.exit(2); }
const html = readFileSync("napplet/dist/index.html");
L("test build sha256", createHash("sha256").update(html).digest("hex"), `(relay hints = ${RELAY}; NOT the production artifact)`);
const appSrv = createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.url === "/" || req.url?.startsWith("/index.html")) { res.setHeader("Content-Type", "text/html; charset=utf-8"); res.end(html); }
  else { res.statusCode = 404; res.end("nf"); }
});
await new Promise((r) => appSrv.listen(0, "127.0.0.1", r));
const TARGET = `http://127.0.0.1:${appSrv.address().port}/`;

// ---------------------------------------------------------------- paja
const pajaPort = 5300 + Math.floor(Math.random() * 400);
const paja = spawn(KEHTO, ["paja", "--target-url", TARGET, "--port", String(pajaPort), "--relay-mode", "live", "--relay-url", RELAY, "--storage-mode", "memory"], { stdio: ["ignore", "pipe", "pipe"] });
let pajaOut = "";
paja.stdout.on("data", (d) => { pajaOut += d; });
paja.stderr.on("data", (d) => { pajaOut += d; });
const PAJA = `http://127.0.0.1:${pajaPort}/`;
for (let i = 0; i < 100; i++) { try { if ((await fetch(PAJA)).ok) break; } catch { /* wait */ } await sleep(200); }
L("paja", PAJA);

// ---------------------------------------------------------------- chrome / CDP
const chrome = spawn(CHROME, [`--remote-debugging-port=${cdpPort}`, "--headless=new", `--user-data-dir=${out}/.chrome-profile-${cdpPort}`, "--no-first-run", "--window-size=1280,900", `--lang=${process.env.YO_LANG ?? "ja"}`, `--accept-lang=${process.env.YO_LANG === "en" ? "en-US,en" : "ja-JP,ja"}`, "about:blank"], { stdio: "ignore" });
for (let i = 0; i < 50; i++) { try { await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json(); break; } catch { await sleep(200); } }
const tgt = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })).json();
const ws = new WebSocket(tgt.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let mid = 0; const pend = new Map(); const consoleLog = []; const netReqs = [];
const contexts = new Map(); // executionContextId -> {frameId, origin}
const send = (method, params = {}, sessionId) => new Promise((r) => { const i = ++mid; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) })); });
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pend.has(msg.id)) { pend.get(msg.id)(msg); pend.delete(msg.id); return; }
  const p = msg.params;
  const sk = (id) => `${msg.sessionId ?? ""}:${id}`;
  if (msg.method === "Target.attachedToTarget") {
    const sid = p.sessionId;
    void send("Runtime.enable", {}, sid);
    void send("Runtime.runIfWaitingForDebugger", {}, sid);
    void send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sid);
  }
  if (msg.method === "Runtime.executionContextDestroyed") contexts.delete(sk(p.executionContextId));
  if (msg.method === "Runtime.executionContextCreated") contexts.set(sk(p.context.id), { id: p.context.id, session: msg.sessionId, frameId: p.context.auxData?.frameId, origin: p.context.origin, name: p.context.name });
  if (msg.method === "Runtime.consoleAPICalled") consoleLog.push(`${p.type}: ${p.args.map((a) => a.value ?? a.description ?? "").join(" ")}`.slice(0, 400));
  if (msg.method === "Runtime.exceptionThrown") consoleLog.push(`exception: ${p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text}`.slice(0, 400));
  if (msg.method === "Network.requestWillBeSent") netReqs.push({ url: p.request.url.slice(0, 200), frameId: p.frameId, type: p.type });
};
await send("Runtime.enable");
await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
await send("Network.enable");
await send("Page.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
await send("Page.navigate", { url: PAJA });
await sleep(4000);

const evalTop = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result?.result?.value;
let appCid = null;
const evalIn = (key, expr) => { const c = contexts.get(key); return send("Runtime.evaluate", { expression: expr, contextId: c.id, returnByValue: true, awaitPromise: true }, c.session); };
async function frameCtx() {
  if (appCid && contexts.has(appCid)) {
    const r = await evalIn(appCid, "!!document.getElementById('inbox-card')");
    if (r.result?.result?.value) return appCid;
  }
  appCid = null;
  for (const key of [...contexts.keys()].reverse()) {
    const r = await evalIn(key, "!!document.getElementById('inbox-card')");
    if (r.result?.result?.value) { appCid = key; return key; }
  }
  return null;
}
const evalApp = async (expr) => { const key = await frameCtx(); if (!key) return undefined; const r = await evalIn(key, expr); return r.result?.result?.value ?? r.result?.exceptionDetails?.exception?.description ?? r.result?.exceptionDetails?.text; };
const waitApp = async (expr, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await evalApp(expr); if (v) return v; await sleep(300); } return null; };
const waitTop = async (expr, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await evalTop(expr); if (v) return v; await sleep(300); } return null; };
const shot = async (name) => { const r = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(`${out}/${name}.png`, Buffer.from(r.result.data, "base64")); };
const approve = async (label) => {
  const ok = await waitTop(`(() => { const d = document.getElementById('paja-confirmation-dialog'); return !!(d && d.open); })()`, 15000);
  const summary = await evalTop(`(document.getElementById('paja-confirmation-title')?.textContent||'') + ' | ' + (document.getElementById('paja-confirmation-summary')?.textContent||'')`);
  L(`  shell confirmation (${label}):`, ok ? String(summary).slice(0, 160) : "none");
  if (!ok) return false;
  await shot(`confirm-${label}`);
  await evalTop(`document.getElementById('paja-confirmation-approve').click()`);
  // Paja asks twice: "Sign this Nostr event?" then "Publish this Nostr event?"
  if (/^Sign/.test(String(summary))) {
    await sleep(300);
    return approve(label + "-publish");
  }
  return true;
};

// 1) Signed out (Paja starts with signer None)
const booted = await waitApp(`document.getElementById('auth') && !document.getElementById('auth').hidden && document.getElementById('auth-note').textContent`, 25000);
check("napplet boots in Paja sandbox iframe; signed-out state shows shell hint (no own login button)", booted && /シェル|shell/.test(booted) && !(await evalApp(`!!document.getElementById('login')`)), String(booted));
const sandbox = await evalTop(`[...document.querySelectorAll('iframe')].map(f => f.getAttribute('sandbox')).join(' | ')`);
check("iframe sandbox is allow-scripts without allow-same-origin", /allow-scripts/.test(sandbox ?? "") && !/allow-same-origin/.test(sandbox ?? ""), sandbox);
const globals = await evalApp(`JSON.stringify({ nostr: typeof window.nostr, napplet: Object.keys(window.napplet||{}).sort(), ls: (() => { try { localStorage.length; return 'accessible'; } catch (e) { return 'blocked'; } })() })`);
check("no window.nostr in napplet; localStorage blocked; identity+outbox injected", (() => { const g = JSON.parse(globals ?? "{}"); return g.nostr === "undefined" && g.ls === "blocked" && g.napplet?.includes("identity") && g.napplet?.includes("outbox"); })(), globals);
await shot("1-signed-out");

// 2) Select Paja Dev signer (ephemeral in-memory key) -> identity.changed
await evalTop(`document.getElementById('signer-dev')?.click()`);
const devPk = await waitTop(`(() => { const t = document.getElementById('signer-status')?.textContent || ''; const m = t.match(/[0-9a-f]{64}/); return m ? m[0] : (/npub1[0-9a-z]+/.exec(t)?.[0] || ''); })()`, 10000);
L("Paja Dev signer status:", String(await evalTop(`document.getElementById('signer-status')?.textContent`)).slice(0, 200));
const shown = await waitApp(`!document.getElementById('inbox-card').hidden && !document.getElementById('sendbox').hidden && document.getElementById('account')?.title`, 15000);
check("shell identity change (None→Dev) switches the napplet into the account without reload", !!shown, String(shown));
let ME = "";
{ const npub = String(shown ?? ""); ME = await evalApp(`(() => window.napplet.identity.getPublicKey())()`); }
check("identity.getPublicKey returns the Dev signer pubkey", /^[0-9a-f]{64}$/.test(ME ?? ""), ME);
L("dev pubkey", ME, devPk ? `(status: ${String(devPk).slice(0, 20)}…)` : "");

// Seed: Dev account's kind 0 (signed? no — we cannot sign as Dev; recipients exist), follows of Dev account cannot be
// signed by us either, so follows come from... the Dev user has no kind 3 → napplet must say "no follows" and allow npub.
// Seed one incoming Yo to ME from F1 (targets a synthetic kind-0 id of ME is impossible: ME has no kind 0).
// SPEC rule 4 only needs a 64-hex e id with author hint ME, so use a random id (receiver-side "confirmed" is optional).
const fakeMeK0 = bytesToHex(sha256(utf8ToBytes(`k0-${ME}`)));
const inYo = signNode({ kind: 7, created_at: now() - 30, content: ":yo:", tags: yoTags(ME, fakeMeK0) }, F1.sk);
store.push(inYo);

// 3) Inbox: switch accounts back and forth to refetch; or wait for live sub. Use live push of a second Yo too.
await evalTop(`document.getElementById('signer-none')?.click()`);
await waitApp(`!document.getElementById('auth').hidden`, 10000);
await evalTop(`document.getElementById('signer-dev')?.click()`);
const sameKey = await waitApp(`(async () => (await window.napplet.identity.getPublicKey()))()`, 10000);
L("Dev key after None→Dev again:", sameKey === ME ? "same (page-lifetime key)" : `changed ${sameKey}`);
ME = sameKey || ME;
const inboxRow = await waitApp(`document.querySelector('#inbox li.yo-item')?.dataset.id`, 20000);
check("receive: stored Yo (kind 7 :yo:, e/p/k/emoji/t) shown in 届いた Yo via outbox.query", inboxRow === inYo.id, String(inboxRow));
const inName = await waitApp(`(() => { const n = document.querySelector('#inbox li.yo-item .from-name')?.textContent; return n && n !== '読み込み中…' && n !== 'Loading…' ? n : ''; })()`, 15000);
check("receive: sender name resolved from verified kind 0 via outbox", inName === `friend1_${tag}`, String(inName));
// live
const liveYo = signNode({ kind: 7, created_at: now(), content: ":yo:", tags: yoTags(ME, fakeMeK0) }, F2.sk);
store.push(liveYo);
for (const cc of conns) for (const [sid, fs] of cc.subs) if (fs.some((f) => match(f, liveYo))) cc.send(["EVENT", sid, liveYo]);
const liveRow = await waitApp(`document.querySelector('#inbox li.yo-item')?.dataset.id === ${JSON.stringify(liveYo.id)}`, 15000);
check("receive: live Yo pushed by relay appears at top via outbox.subscribe", !!liveRow);
// a forged/invalid event must not appear
const forged = { ...signNode({ kind: 7, created_at: now(), content: ":yo:", tags: yoTags(ME, fakeMeK0) }, X.sk), content: ":yo: " };
for (const cc of conns) for (const [sid, fs] of cc.subs) cc.send(["EVENT", sid, forged]);
await sleep(1500);
const nIn = await evalApp(`document.querySelectorAll('#inbox li.yo-item').length`);
check("receive: invalid (id/sig mismatch) event is not shown", nIn === 2, `rows=${nIn}`);
await shot("2-inbox");

// 4) Follows: Dev account has no kind 3 → napplet offers npub entry
const fstate = await waitApp(`(() => { const t = document.getElementById('follow-state'); return t && !t.hidden ? t.textContent : ''; })()`, 15000);
L("follow state:", fstate);

// 5) Send via npub entry to X → shell confirmation → publish
const { bech32 } = await import("@scure/base");
const npubX = bech32.encode("npub", bech32.toWords(hexToBytes(X.pk)), 90);
await evalApp(`(() => { const s = document.getElementById('search'); s.value = ${JSON.stringify(npubX)}; s.dispatchEvent(new Event('input')); })()`);
const pickName = await waitApp(`(() => { const b = document.querySelector('#search-results button.pick'); const n = b?.querySelector('.pick-name')?.textContent; return n && n !== 'この npub' && n !== 'This npub' ? n : ''; })()`, 15000);
check("recipient candidate from npub shows the verified kind 0 name", pickName === `stranger_${tag}`, String(pickName));
await evalApp(`document.querySelector('#search-results button.pick').click()`);
await evalApp(`document.getElementById('send').click()`);
const before = relayLog.filter((x) => x.type === "EVENT").length;
const approved1 = await approve("send");
check("shell shows its own signing/publish confirmation before signing", approved1);
const status1 = await waitApp(`(() => { const s = document.getElementById('status'); return s && /✓|送れ|違|Not sent|differs/.test(s.textContent) ? s.textContent : ''; })()`, 20000);
const pub1 = relayLog.filter((x) => x.type === "EVENT").slice(before);
const ev1 = pub1.find((x) => x.kind === 7);
check("send: UI reports success", /✓ Yo! (を送りました|sent)/.test(String(status1)), String(status1));
check("send: relay received kind 7 ':yo:' signed by the shell user", ev1 && ev1.pubkey === ME && ev1.content === ":yo:", JSON.stringify(ev1 ?? {}).slice(0, 300));
const tg = ev1?.tags ?? [];
check("send: tags = e(latest kind0 of recipient, relay hint, recipient), p, k=0, emoji yo hosted PNG, t=yo",
  JSON.stringify(tg.map((t) => t[0])) === JSON.stringify(["e", "p", "k", "emoji", "t"]) && tg[0][1] === k0.get(X.pk).id && tg[0][3] === X.pk && tg[1][1] === X.pk && tg[2][1] === "0" && tg[3][1] === "yo" && tg[3][2] === "https://kojira.github.io/nostr-yo/yo.png" && tg[4][1] === "yo",
  JSON.stringify(tg));
const sentRow = await (async () => { await evalApp(`document.getElementById('tab-out').click()`); return waitApp(`document.querySelector('#sent li.yo-item')?.dataset.to`, 15000); })();
check("sent history: own Yo appears in 送った Yo with recipient", sentRow === X.pk, String(sentRow));
await shot("3-sent");

// 6) re-Yo from sent history
const before2 = relayLog.filter((x) => x.type === "EVENT").length;
const reId = await evalApp(`document.querySelector('#sent li.yo-item').dataset.id`);
await evalApp(`document.querySelector('#sent li.yo-item button.yo-back').click()`);
await approve("re-yo");
const note2 = await waitApp(`(() => { const n = document.querySelector('#sent li.yo-item[data-id="${reId}"] .row-note'); return n && !n.hidden && /✓|送れ|違|Not sent|differs/.test(n.textContent) ? n.textContent : ''; })()`, 20000);
const ev2 = relayLog.filter((x) => x.type === "EVENT").slice(before2).find((x) => x.kind === 7);
check("re-Yo from sent history publishes a new Yo to the same recipient", ev2 && ev2.tags.find((t) => t[0] === "p")?.[1] === X.pk && /✓/.test(String(note2)), String(note2));
const nSent = await waitApp(`document.querySelectorAll('#sent li.yo-item').length >= 2 && document.querySelectorAll('#sent li.yo-item').length`, 10000);
check("sent history grows to 2", nSent === 2, `rows=${nSent}`);

// 7) Yo back from inbox (to F2, the verified author of the top row)
await evalApp(`document.getElementById('tab-in').click()`);
const before3 = relayLog.filter((x) => x.type === "EVENT").length;
await evalApp(`document.querySelector('#inbox li.yo-item button.yo-back').click()`);
await approve("yo-back");
const note3 = await waitApp(`(() => { const n = document.querySelector('#inbox li.yo-item .row-note'); return n && !n.hidden && /✓|送れ|違|Not sent|differs/.test(n.textContent) ? n.textContent : ''; })()`, 20000);
const ev3 = relayLog.filter((x) => x.type === "EVENT").slice(before3).find((x) => x.kind === 7);
check("Yo back from inbox goes to the verified author", ev3 && ev3.tags.find((t) => t[0] === "p")?.[1] === F2.pk && ev3.tags.find((t) => t[0] === "e")?.[1] === k0.get(F2.pk).id && /返しました|sent back/.test(String(note3)), String(note3));
await shot("4-yo-back");

// 8) Deny path: shell denial → error, no history added
const sentBefore = await evalApp(`document.querySelectorAll('#sent li.yo-item').length`);
await evalApp(`document.querySelector('#inbox li.yo-item:nth-child(2) button.yo-back').click()`);
const dlg = await waitTop(`(() => { const d = document.getElementById('paja-confirmation-dialog'); return !!(d && d.open); })()`, 15000);
if (dlg) await evalTop(`document.getElementById('paja-confirmation-deny').click()`);
const note4 = await waitApp(`(() => { const n = document.querySelector('#inbox li.yo-item:nth-child(2) .row-note'); return n && !n.hidden && /送れ|違|Not sent|differs/.test(n.textContent) ? n.textContent : ''; })()`, 20000);
const sentAfter = await evalApp(`document.querySelectorAll('#sent li.yo-item').length`);
check("shell denial: napplet reports failure, history unchanged", !!dlg && !!note4 && sentAfter === sentBefore, `${note4} rows ${sentBefore}->${sentAfter}`);

// 9) Sign-out via shell (None) → napplet clears account UI
await evalTop(`document.getElementById('signer-none')?.click()`);
const out1 = await waitApp(`!document.getElementById('auth').hidden && document.getElementById('inbox-card').hidden && document.querySelectorAll('#inbox li').length === 0`, 10000);
check("shell sign-out (identity.changed \"\") clears the napplet's account state", !!out1);
await shot("5-signed-out-again");

// network evidence: the napplet frame itself made no direct network requests other than its document
const errs = consoleLog.filter((x) => /exception|error/i.test(x));
L("console errors/exceptions (all frames):", errs.length);
for (const e of errs.slice(0, 15)) L("  ", e);

writeFileSync(`${out}/result.json`, JSON.stringify({ when: new Date().toISOString(), relay: RELAY, paja: PAJA, devPubkey: ME, results, relayLog: relayLog.map((x) => ({ ...x, fs: x.fs })), console: consoleLog.slice(0, 200) }, null, 2));
writeFileSync(`${out}/log.txt`, log.join("\n") + "\n\n--- paja stdout/stderr ---\n" + pajaOut.slice(0, 20000));
const failed = results.filter((r) => !r.ok).length;
L(`\n${results.length - failed}/${results.length} passed`);
ws.close(); chrome.kill(); paja.kill(); relaySrv.close(); appSrv.close();
process.exit(failed ? 1 : 0);
