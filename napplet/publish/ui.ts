// Localhost-only NIP-07 publisher UI. Every network/signing step is a separate button;
// nothing runs on load except reading the local artifact and its unsigned template.
// Untrusted text is rendered with textContent only.
import {
  addressOf, artifactHashOf, authHeader, checkDescriptor, checkManifestFile, checkPublisher, checkSigned,
  dTagOf, manifestTemplate, normalizeRelayUrl, normalizeServer, parseList, uploadAuthTemplate,
  type ManifestFile, type Signed, type Template,
} from "./plan.js";

interface Nip07 { getPublicKey(): Promise<string>; signEvent(e: Template): Promise<unknown> }
// Read via a local cast (the Web variant declares its own global Window.nostr type).
const nip07 = (): Nip07 | undefined => (window as unknown as { nostr?: Nip07 }).nostr;

const $ = (id: string) => document.getElementById(id) as HTMLElement;
const btn = (id: string) => $(id) as HTMLButtonElement;
const log = (msg: string, cls = "") => { const li = document.createElement("li"); li.textContent = `${new Date().toLocaleTimeString()} ${msg}`; if (cls) li.className = cls; $("log").append(li); };
function dl(target: HTMLElement, rows: [string, string][]) {
  target.replaceChildren();
  for (const [k, v] of rows) { const dt = document.createElement("dt"); dt.textContent = k; const dd = document.createElement("dd"); dd.textContent = v; target.append(dt, dd); }
}
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

let bytes: Uint8Array | null = null;
let manifest: ManifestFile | null = null;
let sha = "";
let publisher = "";
let plan: { servers: string[]; relays: string[]; auths: Template[]; manifest: Template } | null = null;
let signedAuths: Signed[] = [];
let uploaded = false;
let signedManifest: Signed | null = null;
let busy = false;

function refresh() {
  const agreed = (($("agree") as HTMLInputElement).checked) && !!plan;
  ($("agree") as HTMLInputElement).disabled = !plan || busy;
  btn("get-pk").disabled = busy;
  btn("review").disabled = busy || !bytes || !manifest;
  btn("sign-upload").disabled = busy || !agreed || signedAuths.length > 0;
  btn("upload").disabled = busy || !agreed || signedAuths.length === 0 || uploaded;
  btn("sign-manifest").disabled = busy || !agreed || !uploaded || !!signedManifest;
  btn("publish").disabled = busy || !agreed || !signedManifest;
}

/** Any change to inputs or publisher discards the plan and everything signed for it. */
function invalidate(reason: string) {
  if (plan || signedAuths.length || signedManifest) log(`内容が変わったため確認と署名済みデータを破棄: ${reason}`);
  plan = null; signedAuths = []; uploaded = false; signedManifest = null;
  ($("agree") as HTMLInputElement).checked = false;
  $("plan").replaceChildren();
  refresh();
}

async function run(label: string, fn: () => Promise<void>) {
  if (busy) return;
  busy = true; refresh();
  try { await fn(); } catch (e) { log(`${label}: ${e instanceof Error ? e.message : String(e)}`, "err"); } finally { busy = false; refresh(); }
}

async function loadArtifact() {
  const [a, m] = await Promise.all([fetch("/artifact/index.html"), fetch("/artifact/manifest.json")]);
  if (!a.ok || !m.ok) throw new Error("成果物を読み込めません（先に build してください）");
  const buf = await a.arrayBuffer();
  const mf = (await m.json()) as unknown;
  const problems = checkManifestFile(mf);
  if (problems.length) throw new Error(`manifest テンプレートが不正: ${problems.join(" / ")}`);
  const mfile = mf as ManifestFile;
  const h = hex(await crypto.subtle.digest("SHA-256", buf));
  if (h !== artifactHashOf(mfile)) throw new Error(`index.html の sha256 (${h}) が manifest の x タグと一致しません。build し直してください`);
  bytes = new Uint8Array(buf); manifest = mfile; sha = h;
  dl($("artifact"), [
    ["ファイル", `dist/index.html (${bytes.length} bytes)`],
    ["sha256（x タグ・Blossom の blob ID）", sha],
    ["d タグ（アプリ名）", dTagOf(mfile)],
    ["タイトル", mfile.tags.find((t) => t[0] === "title")?.[1] ?? "(なし)"],
    ["必須/任意の機能 (R/O)", mfile.tags.filter((t) => t[0] === "R" || t[0] === "O").map((t) => t.join(" ")).join(", ")],
    ["説明 (content)", mfile.content],
  ]);
}

btn("get-pk").onclick = () => run("公開鍵取得", async () => {
  if (!nip07()) throw new Error("NIP-07 拡張が見つかりません");
  const pk = checkPublisher(await nip07()!.getPublicKey());
  if (pk !== publisher) invalidate("公開者が変わりました");
  publisher = pk;
  dl($("publisher"), [["公開鍵 (hex)", pk], ["アプリ登録のアドレス", addressOf(pk, manifest ? dTagOf(manifest) : "?")]]);
  log("公開鍵を取得しました（署名はしていません）", "ok");
});

for (const id of ["servers", "relays"]) $(id).addEventListener("input", () => invalidate("送信先"));
$("agree").addEventListener("change", refresh);

btn("review").onclick = () => run("確認", async () => {
  invalidate("再表示");
  if (!bytes || !manifest) throw new Error("成果物が読み込まれていません");
  if (!publisher) throw new Error("先に公開鍵を取得してください");
  const servers = parseList(($("servers") as HTMLTextAreaElement).value, normalizeServer);
  const relays = parseList(($("relays") as HTMLTextAreaElement).value, normalizeRelayUrl);
  if (!servers.length) throw new Error("Blossom サーバーを 1 つ以上入力してください");
  if (!relays.length) throw new Error("リレーを 1 つ以上入力してください");
  const now = Math.floor(Date.now() / 1000);
  plan = { servers, relays, auths: servers.map((s) => uploadAuthTemplate(sha, s, now)), manifest: manifestTemplate(manifest, servers, now) };
  const box = $("plan");
  const add = (title: string, body: string) => { const h = document.createElement("h3"); h.textContent = title; const p = document.createElement("pre"); p.textContent = body; box.append(h, p); };
  add("公開者", publisher);
  plan.auths.forEach((t, i) => add(`署名①-${i + 1}: アップロード許可 kind 24242（${servers[i]} 用、${t.tags.find((x) => x[0] === "expiration")?.[1]} に失効）`, JSON.stringify(t, null, 2)));
  add(`アップロード: PUT ${servers.map((s) => s + "/upload").join(" , ")}（本文 = dist/index.html、sha256 ${sha}）`, "");
  add("署名③: アプリ登録 kind 35129（この内容がリレーに公開されます）", JSON.stringify(plan.manifest, null, 2));
  add("送信先リレー④", relays.join("\n"));
  log("署名対象を表示しました。確認したらチェックを入れてください");
});

btn("sign-upload").onclick = () => run("アップロード許可の署名", async () => {
  if (!plan || !nip07()) throw new Error("確認が済んでいません");
  const out: Signed[] = [];
  for (const t of plan.auths) {
    const s = await nip07()!.signEvent(t);
    const p = checkSigned(s, t, publisher);
    if (p.length) throw new Error(`署名結果が要求と違います: ${p.join(" / ")}`);
    out.push(s as Signed);
  }
  signedAuths = out;
  log(`アップロード許可に署名しました (${out.length} 件、まだ送信していません)`, "ok");
});

btn("upload").onclick = () => run("アップロード", async () => {
  if (!plan || !bytes) throw new Error("確認が済んでいません");
  const now = Math.floor(Date.now() / 1000);
  let ok = 0;
  for (const [i, server] of plan.servers.entries()) {
    const auth = signedAuths[i]!;
    if (Number(auth.tags.find((t) => t[0] === "expiration")?.[1]) <= now) throw new Error("アップロード許可が失効しました。確認からやり直してください");
    const r = await fetch(`${server}/upload`, { method: "PUT", headers: { Authorization: authHeader(auth), "Content-Type": "text/html", "X-SHA-256": sha }, body: new Blob([bytes as BlobPart], { type: "text/html" }) });
    if (!r.ok) { log(`${server}: HTTP ${r.status} ${(await r.text().catch(() => "")).slice(0, 200)}`, "err"); continue; }
    const err = checkDescriptor(await r.json().catch(() => null), sha);
    if (err) { log(`${server}: ${err}`, "err"); continue; }
    ok++; log(`${server}: アップロード完了 (${sha})`, "ok");
  }
  if (ok !== plan.servers.length) throw new Error(`${ok}/${plan.servers.length} サーバーのみ成功。全サーバー成功までアプリ登録には進めません`);
  uploaded = true;
});

btn("sign-manifest").onclick = () => run("アプリ登録の署名", async () => {
  if (!plan || !nip07()) throw new Error("確認が済んでいません");
  const s = await nip07()!.signEvent(plan.manifest);
  const p = checkSigned(s, plan.manifest, publisher);
  if (p.length) throw new Error(`署名結果が要求と違います: ${p.join(" / ")}`);
  signedManifest = s as Signed;
  log(`アプリ登録に署名しました id=${signedManifest.id}（まだ送信していません）`, "ok");
});

function sendToRelay(url: string, ev: Signed): Promise<string> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (m: string) => { if (done) return; done = true; clearTimeout(timer); try { ws.close(); } catch { /* ignore */ } resolve(m); };
    const ws = new WebSocket(url);
    const timer = setTimeout(() => finish("timeout (10s)"), 10_000);
    ws.onopen = () => ws.send(JSON.stringify(["EVENT", ev]));
    ws.onerror = () => finish("connection error");
    ws.onmessage = (m) => {
      try { const d = JSON.parse(String(m.data)); if (d[0] === "OK" && d[1] === ev.id) finish(d[2] === true ? "OK" : `rejected: ${String(d[3] ?? "")}`); } catch { /* ignore */ }
    };
  });
}

btn("publish").onclick = () => run("リレー送信", async () => {
  if (!plan || !signedManifest) throw new Error("署名が済んでいません");
  const res = await Promise.all(plan.relays.map(async (r) => [r, await sendToRelay(r, signedManifest!)] as const));
  for (const [r, m] of res) log(`${r}: ${m}`, m === "OK" ? "ok" : "err");
  const n = res.filter(([, m]) => m === "OK").length;
  log(`アプリ登録 ${addressOf(publisher, dTagOf(manifest!))}: ${n}/${res.length} リレーが受理`, n ? "ok" : "err");
});

refresh();
void run("成果物の読み込み", loadArtifact);
