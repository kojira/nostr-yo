// Controller tests against a MOCK shell port (throwaway keys generated per run,
// never written to disk). This is not a real shell, signer or relay.
import { test } from "node:test";
import assert from "node:assert/strict";
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { YoController, relayHintOf } from "../src/controller.js";
import type { Filter, PortEvent, PortPublishResult, YoPort } from "../src/port.js";
import { YO_EMOJI_URL } from "../../src/yo.js";

type Ev = { id: string; pubkey: string; sig: string; kind: number; created_at: number; tags: string[][]; content: string };
const NOW = 1_800_000_000;
function key() { const sk = schnorr.utils.randomSecretKey(); return { sk, pk: bytesToHex(schnorr.getPublicKey(sk)) }; }
function sign(e: { kind: number; created_at: number; tags: string[][]; content: string }, sk: Uint8Array): Ev {
  const pubkey = bytesToHex(schnorr.getPublicKey(sk));
  const id = bytesToHex(sha256(utf8ToBytes(JSON.stringify([0, pubkey, e.created_at, e.kind, e.tags, e.content]))));
  return { ...e, pubkey, id, sig: bytesToHex(schnorr.sign(hexToBytes(id), sk)) };
}
const kind0 = (k: { sk: Uint8Array }, at: number, o: object) => sign({ kind: 0, created_at: at, tags: [], content: JSON.stringify(o) }, k.sk);
const yo = (from: { sk: Uint8Array }, to: { pk: string }, k0id: string, at: number, extra: string[][] = [["t", "yo"]]) =>
  sign({ kind: 7, created_at: at, content: ":yo:", tags: [["e", k0id, "", to.pk], ["p", to.pk], ["k", "0"], ["emoji", "yo", YO_EMOJI_URL], ...extra] }, from.sk);

function matches(f: Filter, e: Ev): boolean {
  if (Array.isArray(f.kinds) && !(f.kinds as number[]).includes(e.kind)) return false;
  if (Array.isArray(f.authors) && !(f.authors as string[]).includes(e.pubkey)) return false;
  if (typeof f.since === "number" && e.created_at < f.since) return false;
  for (const [k, v] of Object.entries(f)) {
    if (!k.startsWith("#")) continue;
    const name = k.slice(1);
    if (!e.tags.some((t) => t[0] === name && (v as string[]).includes(t[1] ?? ""))) return false;
  }
  return true;
}

/** Mock shell: in-memory relay store, shell-side signing with the current user's key. */
class MockShell implements YoPort {
  has = { identity: true, outbox: true, resource: false };
  store: Ev[] = [];
  user: { sk: Uint8Array; pk: string } | null = null;
  follows: string[] | null = null;
  publishes: Array<{ template: unknown; opts: unknown }> = [];
  queries: Array<{ filters: Filter[]; opts: unknown }> = [];
  subs = new Set<{ filters: Filter[]; cb: (e: PortEvent) => void }>();
  identityCbs: Array<(pk: string) => void> = [];
  tamper: ((e: Ev) => Ev) | null = null;
  failPublish = "";
  async getPublicKey() { return this.user?.pk ?? ""; }
  onIdentityChanged(cb: (pk: string) => void) { this.identityCbs.push(cb); return { close: () => {} }; }
  switchUser(u: { sk: Uint8Array; pk: string } | null) { this.user = u; for (const cb of this.identityCbs) cb(u?.pk ?? ""); }
  async getFollows() { return this.follows; }
  nip65 = new Map<string, { read: string[]; write: string[] }>();
  async relayPlan(pk: string, direction: "read" | "write") {
    const l = this.nip65.get(pk);
    if (!l) return { relays: ["wss://fallback.mock"], source: "fallback" };
    return { relays: direction === "read" ? l.write : l.read, source: "nip65" };
  }
  async query(filters: Filter[], opts: unknown) {
    this.queries.push({ filters, opts });
    await Promise.resolve();
    return { events: this.store.filter((e) => filters.some((f) => matches(f, e))).map((event) => ({ event, relayHints: ["wss://relay.mock"] })), incomplete: false, error: "" };
  }
  subscribe(filters: Filter[], _o: unknown, cb: (e: PortEvent) => void) {
    const s = { filters, cb };
    this.subs.add(s);
    return { close: () => { this.subs.delete(s); } };
  }
  push(e: Ev) { this.store.push(e); for (const s of this.subs) if (s.filters.some((f) => matches(f, e))) s.cb({ event: e, relayHints: [] }); }
  async publish(template: { kind: number; created_at: number; tags: string[][]; content: string }, opts: unknown): Promise<PortPublishResult> {
    this.publishes.push({ template, opts });
    if (this.failPublish) return { ok: false, error: this.failPublish };
    if (!this.user) return { ok: false, error: "no signer" };
    let ev = sign(template, this.user.sk);
    if (this.tamper) ev = this.tamper(ev);
    this.store.push(ev);
    return { ok: true, event: ev, relays: { "wss://relay.mock": true } };
  }
  imageBytes() { return null; }
}

const flush = () => new Promise((r) => setTimeout(r, 5));

async function setup() {
  const shell = new MockShell();
  const me = key(), alice = key(), bob = key(), mallory = key();
  shell.store.push(kind0(me, NOW - 500, { name: "me" }));
  shell.store.push(kind0(alice, NOW - 900, { name: "alice-old" }));
  const aliceK0 = kind0(alice, NOW - 100, { name: "alice", picture: "https://img.example/a.png" });
  shell.store.push(aliceK0);
  const bobK0 = kind0(bob, NOW - 100, { display_name: "bob" });
  shell.store.push(bobK0);
  const meK0 = shell.store[0]!;
  shell.user = me;
  shell.follows = [alice.pk, bob.pk, "zz-not-hex", me.pk];
  const ctl = new YoController(shell, () => {}, { now: () => NOW, batchMs: 0, relayHints: ["wss://relay.mock"] });
  return { shell, ctl, me, alice, bob, mallory, aliceK0, bobK0, meK0 };
}

test("inbox: only valid Yo for the shell user (signature + SPEC rules) are kept", async () => {
  const { shell, ctl, me, alice, bob, mallory, meK0 } = await setup();
  const good = yo(alice, me, meK0.id, NOW - 50);
  const noT = yo(bob, me, meK0.id, NOW - 40, []); // pre-t-tag Yo: still valid
  const forged = { ...yo(mallory, me, meK0.id, NOW - 30), content: ":yo: " }; // id/sig mismatch
  const tOnly = sign({ kind: 7, created_at: NOW - 20, content: "+", tags: [["p", me.pk], ["k", "0"], ["t", "yo"]] }, mallory.sk);
  const notMine = yo(alice, bob, meK0.id, NOW - 10);
  shell.store.push(good, noT, forged as Ev, tOnly, notMine);
  await ctl.start();
  await flush();
  assert.equal(ctl.account, me.pk);
  assert.equal(ctl.inboxLoaded, true);
  assert.deepEqual(ctl.received.map((y) => y.ev.id), [noT.id, good.id]);
  // live subscription delivers new ones once; duplicates ignored
  const live = yo(mallory, me, meK0.id, NOW - 1);
  shell.push(live);
  shell.push(live);
  assert.equal(ctl.received[0]?.ev.id, live.id);
  assert.equal(ctl.received.length, 3);
});

test("follows: shell identity.getFollows is used, sanitized (hex only, no self)", async () => {
  const { ctl, alice, bob } = await setup();
  await ctl.start();
  await flush(); await flush();
  assert.deepEqual(ctl.follows, [alice.pk, bob.pk]);
  assert.equal(ctl.followPhase, "ready");
  assert.equal(ctl.profile(alice.pk).profile?.name, "alice"); // newest kind 0 wins
  assert.equal(ctl.profile(alice.pk).profile?.picture, "https://img.example/a.png");
  assert.equal(ctl.profile(bob.pk).profile?.displayName, "bob");
});

test("follows: falls back to my kind 3 via outbox when the shell has no follows", async () => {
  const { shell, ctl, me, alice } = await setup();
  shell.follows = null;
  shell.store.push(sign({ kind: 3, created_at: NOW - 10, tags: [["p", alice.pk]], content: "" }, me.sk));
  await ctl.start();
  await flush(); await flush();
  assert.deepEqual(ctl.follows, [alice.pk]);
});

test("send: targets recipient's newest verified kind 0 with e/p/k/emoji/t tags; shell-signed event checked and added to history", async () => {
  const { shell, ctl, me, alice, aliceK0 } = await setup();
  await ctl.start();
  await flush();
  const ok = await ctl.send(alice.pk);
  assert.equal(ok, true);
  const p = shell.publishes[0]!;
  const t = p.template as { kind: number; content: string; tags: string[][]; created_at: number };
  assert.equal(t.kind, 7);
  assert.equal(t.content, ":yo:");
  assert.equal(t.created_at, NOW);
  assert.deepEqual(t.tags, [
    ["e", aliceK0.id, "wss://relay.mock", alice.pk],
    ["p", alice.pk, "wss://relay.mock"],
    ["k", "0"],
    ["emoji", "yo", "https://kojira.github.io/nostr-yo/yo.png"],
    ["t", "yo"],
  ]);
  // no NIP-65 for either side: not required, Yo relay hints only
  assert.deepEqual(p.opts, { toOutbox: false, relays: ["wss://relay.mock"] });
  assert.equal(ctl.sent.length, 1);
  assert.equal(ctl.sent[0]?.to, alice.pk);
  assert.equal(ctl.sent[0]?.ev.pubkey, me.pk);
  assert.equal(ctl.notes.get("main")?.kind, "ok");
  assert.deepEqual(ctl.lastRelays, { "wss://relay.mock": true });
});

test("send routing: uses my NIP-65 outbox and the recipient's inbox relays when the shell knows them", async () => {
  const { shell, ctl, me, alice } = await setup();
  shell.nip65.set(me.pk, { read: ["wss://my-in"], write: ["wss://my-out"] });
  shell.nip65.set(alice.pk, { read: ["wss://alice-in"], write: ["wss://alice-out"] });
  await ctl.start();
  await flush();
  assert.equal(await ctl.send(alice.pk), true);
  assert.deepEqual(shell.publishes[0]!.opts, { toOutbox: true, relays: ["wss://alice-in", "wss://relay.mock"] });
});

test("send: a shell that alters the event (tags or signer) is rejected; nothing added to history", async () => {
  const { shell, ctl, alice, bob, mallory } = await setup();
  await ctl.start();
  await flush();
  shell.tamper = (e) => sign({ ...e, tags: e.tags.map((t) => (t[0] === "p" ? ["p", bob.pk, t[2] ?? ""] : t)) }, shell.user!.sk);
  assert.equal(await ctl.send(alice.pk), false);
  shell.tamper = (e) => sign(e, mallory.sk);
  assert.equal(await ctl.send(alice.pk), false);
  assert.equal(ctl.sent.length, 0);
  assert.equal(ctl.notes.get("main")?.kind, "err");
});

test("send: no kind 0 → not sent; publish failure → error, no history", async () => {
  const { shell, ctl, mallory, alice } = await setup();
  await ctl.start();
  await flush();
  assert.equal(await ctl.send(mallory.pk), false);
  assert.equal(shell.publishes.length, 0);
  shell.failPublish = "publish denied";
  assert.equal(await ctl.send(alice.pk, "s:x"), false);
  assert.match(ctl.notes.get("s:x")?.text ?? "", /publish denied/);
  assert.equal(ctl.sent.length, 0);
});

test("reply (Yo back) goes to the verified author; re-Yo goes to the p tag of my verified sent Yo", async () => {
  const { shell, ctl, me, alice, bob, meK0, bobK0 } = await setup();
  shell.store.push(yo(alice, me, meK0.id, NOW - 50));
  shell.store.push(yo(me, bob, bobK0.id, NOW - 60)); // my earlier Yo to bob (from the Web variant)
  await ctl.start();
  await flush();
  assert.equal(ctl.sent.length, 1);
  const inYo = ctl.received[0]!;
  assert.equal(await ctl.send(inYo.ev.pubkey, `in:${inYo.ev.id}`), true);
  assert.equal(ctl.notes.get(`in:${inYo.ev.id}`)?.text, "✓ Yo! を返しました");
  const prev = ctl.sent.find((s) => s.to === bob.pk)!;
  assert.equal(await ctl.send(prev.to, `s:${prev.ev.id}`), true);
  const recips = shell.publishes.map((p) => (p.template as { tags: string[][] }).tags.find((t) => t[0] === "p")?.[1]);
  assert.deepEqual(recips, [alice.pk, bob.pk]);
  assert.equal(ctl.sent.length, 3);
});

test("shell identity change resets account state; sign-out clears; stale results ignored", async () => {
  const { shell, ctl, me, alice, meK0 } = await setup();
  shell.store.push(yo(alice, me, meK0.id, NOW - 50));
  await ctl.start();
  await flush();
  assert.equal(ctl.received.length, 1);
  const other = key();
  shell.switchUser(other);
  assert.equal(ctl.account, other.pk);
  assert.equal(ctl.received.length, 0);
  await flush();
  assert.equal(ctl.received.length, 0);
  assert.equal(shell.subs.size, 2); // old subscriptions closed, new ones open
  shell.switchUser(null);
  assert.equal(ctl.account, "");
  assert.equal(shell.subs.size, 0);
  assert.equal(await ctl.send(alice.pk), false);
});

test("invalid pubkey from the shell is treated as signed out", async () => {
  const { shell, ctl } = await setup();
  shell.user = { sk: new Uint8Array(32), pk: "f".repeat(64) }; // not a valid x-only point
  await ctl.start();
  assert.equal(ctl.account, "");
});

test("relayHintOf: first valid wss:// hint only", () => {
  assert.equal(relayHintOf(["https://x", "wss://a.example/", "wss://b.example"]), "wss://a.example");
  assert.equal(relayHintOf([]), "");
});
