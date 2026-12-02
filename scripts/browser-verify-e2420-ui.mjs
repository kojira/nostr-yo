// e2420 UI: compact icon-first UI + ja/en (browser language). Run once per language.
// Usage: node scripts/browser-verify-e2420-ui.mjs <siteUrl> <outDir> <ja|en>
// Headless Chrome via CDP (390x844 mobile emulation; Blink, not WebKit).
// A TEST-ONLY NIP-07 mock is injected; signing happens in this Node process with throwaway
// keys generated per run (never written to disk). This is NOT a real NIP-07 extension.
// Relay: a local mock relay (ws://127.0.0.1) started by this script, so queries can be delayed
// and publishes rejected deterministically. Profile pictures use *.nyo.test via CDP interception.
// Usage: node scripts/browser-verify-e2310.mjs <siteUrl> <outDir>
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { deflateSync, crc32 } from "node:zlib";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

const site = process.argv[2];
const out = process.argv[3] ?? "verification/e2420-ui/browser";
const LANG = process.argv[4] === "en" ? "en" : "ja";
mkdirSync(out, { recursive: true });
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = 9300 + Math.floor(Math.random() * 500);
const profile = `${out}/.chrome-profile-${port}`;
const log = [];
const L = (...a) => { const s = a.join(" "); log.push(s); console.log(s); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- fixtures
const keys = new Map();
const K = () => { const sk = schnorr.utils.randomSecretKey(); const pk = bytesToHex(schnorr.getPublicKey(sk)); keys.set(pk, sk); return { sk, pk }; };
const now = () => Math.floor(Date.now() / 1000);
function signNode(e, sk) {
  const pubkey = bytesToHex(schnorr.getPublicKey(sk));
  const id = bytesToHex(sha256(utf8ToBytes(JSON.stringify([0, pubkey, e.created_at, e.kind, e.tags, e.content]))));
  return { ...e, pubkey, id, sig: bytesToHex(schnorr.sign(hexToBytes(id), sk)) };
}
function png(r, g, b) {
  const chunk = (t, d) => { const len = Buffer.alloc(4); len.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(8, 0); ihdr.writeUInt32BE(8, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.concat(Array.from({ length: 8 }, () => Buffer.from([0, ...Array.from({ length: 8 }, () => [r, g, b]).flat()])));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const tag = "e2420" + Math.random().toString(36).slice(2, 6);
const PIC = (n) => `https://img-nocors.nyo.test/${tag}/${n}.png`;
const A = K(), B = K(), R1 = K(), R2 = K(), R3 = K(), X = K();
const profiles = [
  [A, { name: `acctA_${tag}`, picture: PIC("A") }],
  [B, { name: `acctB_${tag}`, picture: PIC("B") }],
  [R1, { name: `r1_${tag}`, picture: PIC("S1") }],
  [R2, { name: `r2nopic_${tag}` }],
  [R3, { name: `r3_${tag}`, picture: PIC("S5") }],
  [X, { name: `x_${tag}`, picture: PIC("C") }],
];
const store = [];
const kind0Of = new Map();
for (const [k, o] of profiles) { const e = signNode({ kind: 0, created_at: now() - 100, tags: [], content: JSON.stringify(o) }, k.sk); store.push(e); kind0Of.set(k.pk, e); }
store.push(signNode({ kind: 3, created_at: now() - 100, tags: [R1, R2, R3].map((k) => ["p", k.pk]), content: "" }, A.sk));
const yoTags = (to, withT = true) => [["e", kind0Of.get(to.pk).id, "", to.pk], ["p", to.pk], ["k", "0"], ["emoji", "yo", "https://kojira.github.io/nostr-yo/yo.png"], ...(withT ? [["t", "yo"]] : [])];
const yo = (to, from, at, withT = true) => signNode({ kind: 7, created_at: at, content: ":yo:", tags: yoTags(to, withT) }, from.sk);
const T0 = now();
// A sent: R1 (newest, t=yo), R2 (no t tag: pre-e2257 compat), R3 (oldest)
const aSent = [yo(R1, A, T0 - 300), yo(R2, A, T0 - 400, false), yo(R3, A, T0 - 500)];
store.push(...aSent);
// Non-Yo events authored by A that must NOT appear as sent
store.push(signNode({ kind: 7, created_at: T0 - 250, content: "+", tags: [["e", kind0Of.get(R1.pk).id], ["p", R1.pk], ["k", "0"]] }, A.sk)); // plain like
store.push(signNode({ kind: 7, created_at: T0 - 240, content: ":yo:", tags: [["e", kind0Of.get(R1.pk).id], ["p", R1.pk], ["k", "0"], ["t", "yo"]] }, A.sk)); // t=yo only, no emoji
store.push({ ...yo(R3, A, T0 - 230), sig: "f".repeat(128) }); // forged signature
// A received from X; B received from R1 (inbox regression)
store.push(yo(A, X, T0 - 200));
store.push(yo(B, R1, T0 - 210));
// B sent one Yo to X
const bSent = yo(X, B, T0 - 220);
store.push(bSent);
const kind0Delay = new Map();
const sentDelay = new Map(); // author -> ms for kind 7 author queries
const relayCtl = { reject: false };

// ---------------------------------------------------------------- mock relay (minimal RFC 6455, text frames)
const relayLog = [];
const match = (f, e) => (!f.kinds || f.kinds.includes(e.kind)) && (!f.authors || f.authors.includes(e.pubkey)) && (!f["#p"] || e.tags.some((t) => t[0] === "p" && f["#p"].includes(t[1]))) && (!f["#k"] || e.tags.some((t) => t[0] === "k" && f["#k"].includes(t[1])));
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
        const delay = Math.max(0, ...fs.flatMap((f) => (f.authors ?? []).map((a) => (f.kinds?.includes(0) ? kind0Delay.get(a) : f.kinds?.includes(7) ? sentDelay.get(a) : 0) ?? 0)));
        relayLog.push({ t: Date.now(), sid, fs, n: evs.length, delay });
        setTimeout(() => { if (!c.subs.has(sid)) return; for (const e of evs) send(["EVENT", sid, e]); send(["EOSE", sid]); }, delay);
      } else if (m[0] === "CLOSE") c.subs.delete(m[1]);
      else if (m[0] === "EVENT") { const e = m[1]; if (relayCtl.reject) { send(["OK", e.id, false, "blocked: test reject"]); continue; } store.push(e); send(["OK", e.id, true, ""]); for (const cc of conns) for (const [sid, fs] of cc.subs) if (fs.some((f) => match(f, e))) cc.send(["EVENT", sid, e]); }
    }
  });
  sock.on("close", () => conns.delete(c)); sock.on("error", () => conns.delete(c));
});
await new Promise((r) => relaySrv.listen(0, "127.0.0.1", r));
const RELAY = `ws://127.0.0.1:${relaySrv.address().port}`;
L("mock relay", RELAY);

// ---------------------------------------------------------------- chrome
const chrome = spawn(CHROME, [`--remote-debugging-port=${port}`, "--headless=new", `--user-data-dir=${profile}`, "--no-first-run", ...(process.env.LNA_OFF ? ["--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights"] : []), "about:blank"], { stdio: "ignore" });
let ver;
for (let i = 0; i < 50; i++) { try { ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); break; } catch { await sleep(200); } }
const imgReqs = []; // intercepted *.nyo.test image requests
const t = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
const ws = new WebSocket(t.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0; const pend = new Map(); const signed = []; const gpk = []; const netReqs = []; const netFail = []; const netResp = new Map();
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const state = { pk: A.pk };
const hold = { on: false, release: null };
ws.onmessage = async (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pend.has(msg.id)) { pend.get(msg.id)(msg); pend.delete(msg.id); return; }
  const p = msg.params;
  if (msg.method === "Fetch.requestPaused") {
    const u = new URL(p.request.url);
    imgReqs.push({ url: p.request.url, headers: p.request.headers, resourceType: p.resourceType });
    const hdr = [{ name: "Content-Type", value: "image/png" }, { name: "Cache-Control", value: "no-store" }];
    if (u.hostname === "img-cors.nyo.test") hdr.push({ name: "Access-Control-Allow-Origin", value: "*" });
    const name = u.pathname.split("/").pop().replace(".png", "");
    const colors = { A: [255, 0, 0], B: [0, 0, 255], C: [0, 200, 0], S1: [255, 160, 0], S5: [0, 200, 200] };
    if (name === "missing" || !colors[name]) await send("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: 404, responseHeaders: [{ name: "Content-Type", value: "text/plain" }], body: Buffer.from("nf").toString("base64") });
    else await send("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: 200, responseHeaders: hdr, body: png(...colors[name]).toString("base64") });
    return;
  }
  if (msg.method === "Runtime.bindingCalled" && p.name === "__mockSign") {
    const { reqId, ev } = JSON.parse(p.payload);
    if (hold.on) { await new Promise((r) => (hold.release = r)); }
    const e = signNode({ kind: ev.kind, created_at: ev.created_at, tags: ev.tags, content: ev.content }, keys.get(state.pk));
    signed.push(e);
    await send("Runtime.evaluate", { expression: `window.__mockResolve(${reqId}, ${JSON.stringify(e)})` });
  }
  if (msg.method === "Runtime.bindingCalled" && p.name === "__mockGpk") gpk.push(Date.now());
  if (msg.method === "Runtime.exceptionThrown") L(`EXCEPTION ${JSON.stringify(p.exceptionDetails.exception?.description ?? p.exceptionDetails.text)}`);
  if (msg.method === "Network.requestWillBeSent") netReqs.push({ id: p.requestId, url: p.request.url, type: p.type, headers: p.request.headers, initiator: p.initiator?.type, policy: p.request.referrerPolicy });
  if (msg.method === "Network.responseReceived") netResp.set(p.requestId, { url: p.response.url, status: p.response.status, acao: Object.entries(p.response.headers).find(([k]) => k.toLowerCase() === "access-control-allow-origin")?.[1] ?? null });
  if (msg.method === "Network.loadingFailed") netFail.push({ id: p.requestId, error: p.errorText, cors: p.corsErrorStatus ?? null, blocked: p.blockedReason ?? null });
};
await send("Runtime.enable"); await send("Page.enable"); await send("Network.enable");
await send("Network.setCacheDisabled", { cacheDisabled: true });
await send("Fetch.enable", { patterns: [{ urlPattern: "*://*.nyo.test/*", requestStage: "Request" }] });
await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, screenWidth: 390, screenHeight: 844 });
await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await send("Emulation.setUserAgentOverride", { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 nyo-test", acceptLanguage: LANG === "ja" ? "ja-JP,ja" : "en-US,en" });
await send("Runtime.addBinding", { name: "__mockSign" });
await send("Runtime.addBinding", { name: "__mockGpk" });
await send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => { let n = 0; const p = new Map();
  window.__mockPk = sessionStorage.getItem('__mockPk') || ${JSON.stringify(A.pk)};
  window.__mockResolve = (i, e) => { p.get(i)(e); p.delete(i); };
  window.nostr = { __TEST_MOCK__: true,
    getPublicKey: async () => { __mockGpk("1"); return window.__mockPk; },
    signEvent: (ev) => new Promise((res) => { const i = ++n; p.set(i, res); __mockSign(JSON.stringify({ reqId: i, ev })); }) }; })();` });
const evalJs = async (expr) => (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result?.result?.value;
const setPk = async (pk) => { state.pk = pk; await evalJs(`window.__mockPk=${JSON.stringify(pk)}; sessionStorage.setItem('__mockPk', ${JSON.stringify(pk)})`); };
const shot = async (file, full = false) => { const r = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: full }); writeFileSync(`${out}/${file}`, Buffer.from(r.result.data, "base64")); };
async function waitFor(expr, ms) { const end = Date.now() + ms; while (Date.now() < end) { if (await evalJs(expr)) return true; await sleep(250); } return false; }



const result = { site, lang: LANG, chrome: ver?.Browser, relay: "local mock relay (this script)", nip07: "TEST MOCK (not a real extension)", startedAt: new Date().toISOString(), checks: {} };
const C = result.checks;
const J = LANG === "ja";
const W = J ? {
  tabIn: "届いた Yo", tabOut: "送った Yo", back: /^.+ に Yo! を返す$/, again: /^.+ にもう一度 Yo! を送る$/, login: "拡張でログイン",
  prompt: (n) => `拡張で署名してください（宛先: ${n}・内容: Yo!）…`, ok: "✓ Yo! を送りました", cancel: "署名がキャンセルされました",
  mismatch: "拡張のアカウントが違います。メニューから切り替えてください", menu: "メニュー", sendTo: (n) => `${n} に Yo! を送る`, other: "en",
} : {
  tabIn: "Received Yo", tabOut: "Sent Yo", back: /^Yo! back to .+$/, again: /^Send Yo! to .+ again$/, login: "Log in with extension",
  prompt: (n) => `Sign in your extension (to: ${n}, content: Yo!)…`, ok: "✓ Yo! sent", cancel: "Signing was cancelled",
  mismatch: "Extension is on a different account. Switch from the menu", menu: "Menu", sendTo: (n) => `Send Yo! to ${n}`, other: "ja",
};
const jaChars = `/[ぁ-んァ-ン]/`;

// ---- setup ----
await send("Page.navigate", { url: site }); await sleep(1200);
await evalJs(`localStorage.clear(); localStorage.setItem('nostr-yo:relays', JSON.stringify([${JSON.stringify(RELAY)}]))`);
await send("Page.reload", { ignoreCache: true }); await sleep(1500);
C.langFromBrowser = await evalJs(`document.documentElement.lang===${JSON.stringify(LANG)} && document.getElementById('login').innerText===${JSON.stringify(W.login)}`);
C.menuIconLabelled = await evalJs(`(()=>{const b=document.getElementById('menu-btn'); return b.getAttribute('aria-label')===${JSON.stringify(W.menu)} && !!b.querySelector('svg[aria-hidden=true]')})()`);
await shot(`00-${LANG}-login.png`);
await evalJs(`document.getElementById('login').click()`);
await waitFor(`document.querySelectorAll('#inbox li').length===1 && !/(読み込み中|Loading)/.test(document.querySelector('#inbox .from-name')?.innerText||'')`, 15000);
await sleep(600);
// compact UI: tabs are icons with accessible names, no visible words
C.tabsAreIconsWithNames = await evalJs(`(()=>{const a=document.getElementById('tab-in'), b=document.getElementById('tab-out'); return a.getAttribute('aria-label')===${JSON.stringify(W.tabIn)} && b.getAttribute('aria-label')===${JSON.stringify(W.tabOut)} && a.innerText.trim()==='' && b.innerText.trim()==='' && !!a.querySelector('svg') && !!b.querySelector('svg') && a.getAttribute('role')==='tab'})()`);
C.noSendHeading = await evalJs(`!document.querySelector('#sendbox h2')`);
C.replyButtonIconYo = await evalJs(`(()=>{const b=document.querySelector('#inbox .yo-back'); return !!b && b.innerText.trim()==='Yo!' && !!b.querySelector('svg') && ${W.back}.test(b.getAttribute('aria-label'))})()`);
C.searchPlaceholderShort = await evalJs(`document.getElementById('search').placeholder.length<=12`);
C.noOtherLanguageVisible = await evalJs(J ? `true` : `!${jaChars}.test(document.body.innerText.replace(/x_${tag}|acct\\w+/g,''))`);
C.noHorizontalOverflow = await evalJs(`document.documentElement.scrollWidth<=innerWidth`);
await shot(`01-${LANG}-inbox.png`);
await evalJs(`document.getElementById('tab-out').click()`);
await waitFor(`document.querySelectorAll('#sent li').length===3 && [...document.querySelectorAll('#sent .from-name')].every(n=>!/(読み込み中|Loading)/.test(n.innerText))`, 15000);
await sleep(500);
C.tabSwitchByIcon = await evalJs(`document.getElementById('tab-out').getAttribute('aria-selected')==='true' && !document.getElementById('panel-out').hidden && document.getElementById('panel-in').hidden`);
C.againButtonsLabelled = await evalJs(`(()=>{const bs=[...document.querySelectorAll('#sent .yo-back')]; return bs.length===3 && bs.every(b=>b.innerText.trim()==='Yo!' && ${W.again}.test(b.getAttribute('aria-label')))})()`);
await shot(`02-${LANG}-sent.png`);
await evalJs(`document.getElementById('tab-in').click()`);

// ---- send to a follow: the sign prompt names the recipient and the content ----
await evalJs(`(()=>{const s=document.getElementById('search'); s.value='r1_'; s.dispatchEvent(new Event('input'));})()`);
await waitFor(`!!document.querySelector('#search-results button.pick')`, 8000);
await evalJs(`document.querySelector('#search-results button.pick').click()`);
const r1name = `r1_${tag}`;
C.sendButtonNamesRecipient = await evalJs(`document.getElementById('send').getAttribute('aria-label')===${JSON.stringify(W.sendTo(r1name))}`);
hold.on = true;
const n0 = signed.length;
await evalJs(`document.getElementById('send').click()`);
C.signPromptShowsRecipientAndContent = await waitFor(`document.getElementById('status').innerText===${JSON.stringify(W.prompt(r1name))}`, 15000);
await shot(`03-${LANG}-sign-prompt.png`);
hold.on = false; hold.release?.();
C.sendOk = await waitFor(`document.getElementById('status').innerText===${JSON.stringify(W.ok)}`, 20000);
const ev = signed[signed.length - 1];
C.signedOnce = signed.length === n0 + 1;
C.yoFormatUnchanged = !!ev && ev.kind === 7 && ev.content === ":yo:" && ev.tags.find((t) => t[0] === "p")?.[1] === R1.pk && JSON.stringify(ev.tags.map((t) => t[0])) === JSON.stringify(["e", "p", "k", "emoji", "t"]) && ev.tags[3][2] === "https://kojira.github.io/nostr-yo/yo.png";
await shot(`04-${LANG}-sent-ok.png`);

// ---- cancelled signature: localized error, nothing signed ----
await send("Runtime.evaluate", { expression: `window.__origSign=window.nostr.signEvent; window.nostr.signEvent=async()=>{throw new Error('user cancelled')}` });
await evalJs(`document.querySelector('#inbox .yo-back').click()`);
C.cancelLocalized = await waitFor(`(document.querySelector('#inbox .row-note')?.innerText||'')===${JSON.stringify(W.cancel)}`, 15000);
await evalJs(`window.nostr.signEvent=window.__origSign`);
// ---- extension on another account: refused before signing, localized ----
const n1 = signed.length;
state.pk = B.pk; await evalJs(`window.__mockPk=${JSON.stringify(B.pk)}`);
await evalJs(`document.querySelector('#inbox .yo-back').click()`);
C.mismatchRefusedLocalized = await waitFor(`(document.querySelector('#inbox .row-note')?.innerText||'')===${JSON.stringify(W.mismatch)}`, 10000) && signed.length === n1;
state.pk = A.pk; await evalJs(`window.__mockPk=${JSON.stringify(A.pk)}`);
await shot(`05-${LANG}-errors.png`);

// ---- manual toggle switches language and is remembered ----
await evalJs(`document.getElementById('lang-btn').click()`);
await sleep(300);
C.toggleSwitches = await evalJs(`document.documentElement.lang===${JSON.stringify(W.other)} && document.getElementById('tab-in').getAttribute('aria-label')!==${JSON.stringify(W.tabIn)} && localStorage.getItem('nostr-yo:lang')===${JSON.stringify(W.other)}`);
await send("Page.reload", { ignoreCache: true }); await sleep(1500);
C.toggleRemembered = await evalJs(`document.documentElement.lang===${JSON.stringify(W.other)}`);
await evalJs(`localStorage.removeItem('nostr-yo:lang')`);

result.finishedAt = new Date().toISOString();
result.pass = Object.values(C).filter(Boolean).length;
result.total = Object.keys(C).length;
writeFileSync(`${out}/result.json`, JSON.stringify(result, null, 2));
writeFileSync(`${out}/log.txt`, log.join("\n") + "\n");
console.log(JSON.stringify(C));
console.log(`PASS ${result.pass}/${result.total}`, Object.entries(C).filter(([, v]) => !v).map(([k]) => k).join(" "));
ws.close(); chrome.kill(); relaySrv.close(); for (const c of conns) c.sock.destroy();
await sleep(500);
try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
process.exit(0);
