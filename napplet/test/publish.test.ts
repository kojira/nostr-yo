// Publisher plan/check logic (throwaway keys generated per run, never written to disk).
import { test } from "node:test";
import assert from "node:assert/strict";
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import {
  authHeader, checkDescriptor, checkManifestFile, checkSigned, manifestTemplate, normalizeRelayUrl, normalizeServer,
  parseList, uploadAuthTemplate, type ManifestFile, type Template,
} from "../publish/plan.js";

const sk = schnorr.utils.randomSecretKey();
const pk = bytesToHex(schnorr.getPublicKey(sk));
function sign(t: Template, key = sk) {
  const pubkey = bytesToHex(schnorr.getPublicKey(key));
  const id = bytesToHex(sha256(utf8ToBytes(JSON.stringify([0, pubkey, t.created_at, t.kind, t.tags, t.content]))));
  return { ...t, pubkey, id, sig: bytesToHex(schnorr.sign(hexToBytes(id), key)) };
}
const H = "a".repeat(64);
const mf: ManifestFile = { kind: 35129, tags: [["d", "nostr-yo"], ["x", H], ["title", "Yo"], ["R", "identity"], ["O", "resource"]], content: "desc" };

test("manifest template validation", () => {
  assert.deepEqual(checkManifestFile(mf), []);
  assert.ok(checkManifestFile({ ...mf, sig: "x" }).length);
  assert.ok(checkManifestFile({ ...mf, tags: [["d", "nostr-yo"]] }).length);
  assert.ok(checkManifestFile({ ...mf, tags: [...mf.tags, ["server", "https://x"]] }).length);
  assert.ok(checkManifestFile({ ...mf, content: " " }).length);
});

test("destinations: https/wss only, http/ws only for localhost; normalized and de-duplicated", () => {
  assert.equal(normalizeServer("https://blossom.example.com/"), "https://blossom.example.com");
  assert.equal(normalizeServer("http://127.0.0.1:3000"), "http://127.0.0.1:3000");
  assert.throws(() => normalizeServer("http://blossom.example.com"));
  assert.throws(() => normalizeServer("https://u:p@blossom.example.com"));
  assert.equal(normalizeRelayUrl("wss://relay.example.com/"), "wss://relay.example.com");
  assert.throws(() => normalizeRelayUrl("ws://relay.example.com"));
  assert.throws(() => normalizeRelayUrl("https://relay.example.com"));
  assert.deepEqual(parseList("wss://a.example\nwss://a.example/ wss://b.example", normalizeRelayUrl), ["wss://a.example", "wss://b.example"]);
});

test("upload auth and manifest templates carry exactly the confirmed values", () => {
  const a = uploadAuthTemplate(H, "https://blossom.example.com", 1000);
  assert.deepEqual(a.tags, [["t", "upload"], ["x", H], ["expiration", "1600"], ["server", "blossom.example.com"]]);
  assert.equal(a.kind, 24242);
  const m = manifestTemplate(mf, ["https://s1.example", "https://s2.example"], 2000);
  assert.equal(m.kind, 35129);
  assert.equal(m.content, "desc");
  assert.deepEqual(m.tags, [...mf.tags, ["server", "https://s1.example"], ["server", "https://s2.example"]]);
});

test("signed result must equal the request, by the confirmed pubkey, with a valid signature", () => {
  const t = manifestTemplate(mf, ["https://s1.example"], 2000);
  assert.deepEqual(checkSigned(sign(t), t, pk), []);
  assert.ok(checkSigned(sign({ ...t, tags: [...t.tags, ["server", "https://evil.example"]] }), t, pk).includes("tags differ from the request"));
  assert.ok(checkSigned(sign({ ...t, content: "other" }), t, pk).length);
  assert.ok(checkSigned(sign(t, schnorr.utils.randomSecretKey()), t, pk).some((p) => p.includes("different pubkey")));
  const s = sign(t);
  assert.deepEqual(checkSigned({ ...s, sig: "0".repeat(128) }, t, pk), ["id or signature is invalid"]);
});

test("auth header is base64url(no pad) of the signed JSON; descriptor must match", () => {
  const s = sign(uploadAuthTemplate(H, "https://blossom.example.com", 1000));
  const h = authHeader(s);
  assert.match(h, /^Nostr [A-Za-z0-9_-]+$/);
  assert.deepEqual(JSON.parse(Buffer.from(h.slice(6), "base64url").toString()), s);
  assert.equal(checkDescriptor({ sha256: H.toUpperCase() }, H), null);
  assert.ok(checkDescriptor({ sha256: "b".repeat(64) }, H));
  assert.ok(checkDescriptor(null, H));
});
