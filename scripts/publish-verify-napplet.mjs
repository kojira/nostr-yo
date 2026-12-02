// Local check of the napplet NIP-07 publisher page (napplet/publish) in headless Chrome.
// REAL: the publisher server + page, its fetch/WebSocket code, Chrome.
// MOCK (all on 127.0.0.1, nothing leaves the machine): window.nostr (injected; forwards to a
// signer in this process using a throwaway key generated per run, never written to disk),
// the Blossom server and the relay. No real NIP-07 extension or user key is involved.
// Usage (from napplet/, after build): node ../scripts/publish-verify-napplet.mjs <outDir>
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

const out = process.argv[2] ?? "../verification/napplet/publisher";
mkdirSync(out, { recursive: true });
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`); };
const rnd = () => 20000 + Math.floor(Math.random() * 20000);

// ---- mock signer (throwaway key) ----
const sk = schnorr.utils.randomSecretKey();
const pk = bytesToHex(schnorr.getPublicKey(sk));
const signCalls = [];
let tamper = false;
function sign(t) {
  const e = tamper ? { ...t, tags: [...t.tags, ["server", "https://evil.example"]] } : t;
  const id = bytesToHex(sha256(utf8ToBytes(JSON.stringify([0, pk, e.created_at, e.kind, e.tags, e.content]))));
  return { ...e, pubkey: pk, id, sig: bytesToHex(schnorr.sign(hexToBytes(id), sk)) };
}
// ---- mock Blossom + signer endpoint ----
const uploads = [];
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "PUT, POST, HEAD", "Access-Control-Allow-Headers": "Authorization, Content-Type, X-SHA-256" };
const BL = rnd();
const blossom = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    if (req.method === "OPTIONS") return res.writeHead(204, cors).end();
    if (req.url === "/__sign" && req.method === "POST") {
      const t = JSON.parse(body.toString()); signCalls.push(t);
      return res.writeHead(200, { ...cors, "Content-Type": "application/json" }).end(JSON.stringify(sign(t)));
    }
    if (req.url === "/upload" && req.method === "PUT") {
      const h = createHash("sha256").update(body).digest("hex");
      let auth = null;
      try { auth = JSON.parse(Buffer.from(String(req.headers.authorization).slice(6), "base64url").toString()); } catch { /* ignore */ }
      uploads.push({ sha: h, xHeader: req.headers["x-sha-256"], auth, size: body.length });
      return res.writeHead(200, { ...cors, "Content-Type": "application/json" }).end(JSON.stringify({ sha256: h, size: body.length, url: `http://127.0.0.1:${BL}/${h}` }));
    }
    res.writeHead(404, cors).end();
  });
});
await new Promise((r) => blossom.listen(BL, "127.0.0.1", r));
// ---- mock relay (minimal RFC 6455) ----
const relayEvents = [];
const RL = rnd();
const relay = createServer();
relay.on("upgrade", (req, sock) => {
  const acc = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acc}\r\n\r\n`);
  const send = (m) => { const p = Buffer.from(JSON.stringify(m)); sock.write(Buffer.concat([Buffer.from([0x81, p.length < 126 ? p.length : 126]), p.length < 126 ? Buffer.alloc(0) : Buffer.from([p.length >> 8, p.length & 255]), p])); };
  let buf = Buffer.alloc(0);
  sock.on("error", () => {});
  sock.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 2) {
      const op = buf[0] & 15; let len = buf[1] & 127; let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4); const data = Buffer.from(buf.subarray(off + 4, off + 4 + len)).map((b, i) => b ^ mask[i % 4]);
      buf = buf.subarray(off + 4 + len);
      if (op === 8) { sock.end(); return; }
      if (op !== 1) continue;
      const m = JSON.parse(Buffer.from(data).toString());
      if (m[0] === "EVENT") { relayEvents.push(m[1]); send(["OK", m[1].id, true, ""]); }
    }
  });
});
await new Promise((r) => relay.listen(RL, "127.0.0.1", r));

// ---- publisher server (real) ----
const PP = rnd();
const pub = spawn(process.execPath, ["publish/server.mjs", "--port", String(PP)], { stdio: ["ignore", "pipe", "inherit"] });
for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${PP}/`); break; } catch { await sleep(200); } }
const URL0 = `http://127.0.0.1:${PP}/`;
// Host header check (DNS-rebinding guard): node http lets us set Host explicitly.
const badHost = await new Promise((r) => { import("node:http").then(({ request }) => request({ host: "127.0.0.1", port: PP, path: "/", headers: { Host: "evil.example" } }, (res) => r(res.statusCode)).end()); });
check("non-local Host header rejected (403)", badHost === 403, String(badHost));
const pubHost = (await import("node:child_process")).spawnSync("/usr/sbin/lsof", ["-nP", `-iTCP:${PP}`, "-sTCP:LISTEN"]).stdout?.toString() ?? "";
check("server listens on 127.0.0.1 only", /127\.0\.0\.1:/.test(pubHost) && !/\*:/.test(pubHost), pubHost.split("\n")[1]?.trim());

process.on("exit", () => { try { pub.kill(); } catch {} try { chrome?.kill(); } catch {} });
process.on("uncaughtException", (e) => { console.error(e); process.exit(1); });
// ---- Chrome via CDP ----
const CDP = rnd();
var chrome = spawn(CHROME, [`--remote-debugging-port=${CDP}`, "--headless=new", `--user-data-dir=${out}/.chrome-profile-${CDP}`, "--no-first-run", "--window-size=1000,1400", "about:blank"], { stdio: "ignore" });
for (let i = 0; i < 50; i++) { try { await (await fetch(`http://127.0.0.1:${CDP}/json/version`)).json(); break; } catch { await sleep(200); } }
const tgt = await (await fetch(`http://127.0.0.1:${CDP}/json/new?about:blank`, { method: "PUT" })).json();
const ws = new WebSocket(tgt.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let mid = 0; const pend = new Map();
ws.addEventListener("message", (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } });
const send = (method, params = {}) => new Promise((r) => { const i = ++mid; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result?.result?.value;
const shot = async (name) => { const r = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true }); writeFileSync(`${out}/${name}.png`, Buffer.from(r.result.data, "base64")); };
await send("Page.enable"); await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1000, height: 1400, deviceScaleFactor: 1, mobile: false });
// Mock NIP-07 provider (counts getPublicKey; signEvent forwards to the throwaway signer).
await send("Page.addScriptToEvaluateOnNewDocument", { source: `window.__pkCalls=0; window.nostr={ getPublicKey: async()=>{window.__pkCalls++; return ${JSON.stringify(pk)};}, signEvent: async(t)=> (await fetch('http://127.0.0.1:${BL}/__sign',{method:'POST',body:JSON.stringify(t)})).json() };` });
await send("Page.navigate", { url: URL0 });
await sleep(1500);
const dis = (id) => ev(`document.getElementById(${JSON.stringify(id)}).disabled`);
const click = (id) => ev(`document.getElementById(${JSON.stringify(id)}).click()`);
const logText = () => ev(`document.getElementById('log').innerText`);
const artifactSha = createHash("sha256").update(readFileSync("dist/index.html")).digest("hex");

const art = await ev(`document.getElementById('artifact').innerText`);
check("artifact shown with sha256 = dist/index.html and d=nostr-yo", art?.includes(artifactSha) && art.includes("nostr-yo"), artifactSha.slice(0, 12));
check("on load: no getPublicKey, no signature, no upload, no relay send", (await ev("window.__pkCalls")) === 0 && signCalls.length === 0 && uploads.length === 0 && relayEvents.length === 0);
check("action buttons disabled before confirmation", (await dis("sign-upload")) && (await dis("upload")) && (await dis("sign-manifest")) && (await dis("publish")));
await shot("1-loaded");

await click("get-pk"); await sleep(300);
check("get-pk shows publisher pubkey, no signature", (await ev(`document.getElementById('publisher').innerText`))?.includes(pk) && signCalls.length === 0);
await ev(`(()=>{const s=document.getElementById('servers'); s.value='http://127.0.0.1:${BL}'; s.dispatchEvent(new Event('input')); const r=document.getElementById('relays'); r.value='ws://127.0.0.1:${RL}'; r.dispatchEvent(new Event('input'));})()`);
await ev(`(()=>{document.getElementById('servers').value='https://remote.example'; })()`);
await ev(`(()=>{const s=document.getElementById('servers'); s.value='http://blossom.example.com'; })()`);
await click("review"); await sleep(300);
check("non-https remote Blossom URL rejected at review", (await logText()).includes("https://") && !(await ev(`document.getElementById('plan').innerText`)));
await ev(`(()=>{const s=document.getElementById('servers'); s.value='http://127.0.0.1:${BL}'; s.dispatchEvent(new Event('input'));})()`);
await click("review"); await sleep(300);
const planText = await ev(`document.getElementById('plan').innerText`);
check("review shows publisher, kind 24242 upload auth, kind 35129 registration, server tag and relay", [pk, "24242", "35129", `"server",\n    "http://127.0.0.1:${BL}"`.replace(/\n\s+/, ""), `ws://127.0.0.1:${RL}`].every((s) => planText.replace(/\n\s+/g, "").includes(s.replace(/\n\s+/g, ""))));
check("review alone signs/sends nothing; actions still need the confirmation checkbox", signCalls.length === 0 && (await dis("sign-upload")));
await shot("2-review");

await ev(`(()=>{const a=document.getElementById('agree'); a.checked=true; a.dispatchEvent(new Event('change'));})()`);
check("after confirmation only step ① is enabled", !(await dis("sign-upload")) && (await dis("upload")) && (await dis("sign-manifest")) && (await dis("publish")));
await click("sign-upload"); await sleep(500);
check("① signs exactly one kind 24242 (t=upload, x=artifact, server=host), nothing uploaded yet", signCalls.length === 1 && signCalls[0].kind === 24242 && JSON.stringify(signCalls[0].tags).includes(artifactSha) && JSON.stringify(signCalls[0].tags).includes(`127.0.0.1:${BL}`) && uploads.length === 0);
await click("upload"); await sleep(800);
check("② uploads dist/index.html bytes with the signed auth; nothing on relay yet", uploads.length === 1 && uploads[0].sha === artifactSha && uploads[0].xHeader === artifactSha && uploads[0].auth?.kind === 24242 && uploads[0].auth?.pubkey === pk && relayEvents.length === 0);
await click("sign-manifest"); await sleep(500);
const m = signCalls[1];
check("③ signs kind 35129 = plugin template + server tag; nothing sent yet", signCalls.length === 2 && m.kind === 35129 && m.tags.some((t) => t[0] === "x" && t[1] === artifactSha) && m.tags.some((t) => t[0] === "d" && t[1] === "nostr-yo") && m.tags.some((t) => t[0] === "server") && relayEvents.length === 0);
await click("publish"); await sleep(1200);
check("④ sends the signed 35129 to the mock relay only after the click; relay OK shown", relayEvents.length === 1 && relayEvents[0].kind === 35129 && relayEvents[0].pubkey === pk && (await logText()).includes("1/1"));
await shot("3-published");

// Changing a destination discards confirmation + signatures.
await ev(`(()=>{const r=document.getElementById('relays'); r.value='ws://127.0.0.1:1'; r.dispatchEvent(new Event('input'));})()`);
check("editing destinations discards confirmation and signed data", (await dis("publish")) && (await dis("sign-upload")) && !(await ev(`document.getElementById('agree').checked`)));
// Tampering signer: signature over different tags must be rejected before any upload.
tamper = true;
await ev(`(()=>{const r=document.getElementById('relays'); r.value='ws://127.0.0.1:${RL}'; r.dispatchEvent(new Event('input'));})()`);
await click("review"); await sleep(300);
await ev(`(()=>{const a=document.getElementById('agree'); a.checked=true; a.dispatchEvent(new Event('change'));})()`);
const nUp = uploads.length;
await click("sign-upload"); await sleep(500);
check("signer returning different tags is rejected; upload stays disabled", (await logText()).includes("tags differ") && (await dis("upload")) && uploads.length === nUp);
await shot("4-tamper-rejected");

writeFileSync(`${out}/result.json`, JSON.stringify({ when: new Date().toISOString(), artifactSha, pass: results.filter((r) => r.ok).length, total: results.length, results }, null, 2));
console.log(`${results.filter((r) => r.ok).length}/${results.length}`);
ws.close(); chrome.kill(); pub.kill(); blossom.close(); relay.close();
process.exit(results.every((r) => r.ok) ? 0 : 1);
