// Pure logic for the localhost-only NIP-07 publisher (no DOM, no network).
// Builds the two unsigned event templates the user is asked to sign and checks that
// whatever the NIP-07 extension returns is exactly that template, signed by the
// pubkey shown to the user. Signature/id verification reuses the Web variant's code.
import { isHex64, isValidXOnlyPubkey, verifyEventSignature } from "../../src/yo.js";

export const UPLOAD_AUTH_KIND = 24242; // BUD-01/02 Blossom authorization
export const NAPPLET_KIND_NAMED = 35129; // NIP-5D named napplet manifest
export const UPLOAD_AUTH_TTL = 600; // seconds; short so a leaked header expires quickly

export interface Template { kind: number; created_at: number; tags: string[][]; content: string }
export interface Signed extends Template { id: string; pubkey: string; sig: string }

/** What the Vite plugin wrote to dist/.nip5a-manifest.json (unsigned). */
export interface ManifestFile { kind: number; tags: string[][]; content: string; artifactHash?: string }

/** Validate the plugin's unsigned manifest template; returns problems (empty = OK). */
export function checkManifestFile(m: unknown): string[] {
  const p: string[] = [];
  if (typeof m !== "object" || m === null) return ["manifest template is not an object"];
  const f = m as Record<string, unknown>;
  if (f.kind !== NAPPLET_KIND_NAMED) p.push(`kind is not ${NAPPLET_KIND_NAMED}`);
  if ("sig" in f || "id" in f || "pubkey" in f) p.push("template is already signed (expected an unsigned template)");
  const tags = f.tags;
  if (!Array.isArray(tags) || !tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === "string"))) {
    p.push("tags are not a string matrix");
    return p;
  }
  const t = tags as string[][];
  const d = t.filter((x) => x[0] === "d"), x = t.filter((y) => y[0] === "x");
  if (d.length !== 1 || !d[0]?.[1]) p.push("exactly one non-empty d tag required");
  if (x.length !== 1 || x[0]?.length !== 2 || !isHex64(x[0]?.[1])) p.push("exactly one x tag (sha256 of index.html) required");
  if (t.some((y) => y[0] === "server")) p.push("template must not contain server tags (added from the confirmed plan)");
  if (typeof f.content !== "string" || !f.content.trim()) p.push("content (description) is empty");
  return p;
}

export const artifactHashOf = (m: ManifestFile): string => m.tags.find((t) => t[0] === "x")?.[1] ?? "";
export const dTagOf = (m: ManifestFile): string => m.tags.find((t) => t[0] === "d")?.[1] ?? "";

const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])$/;

/** Blossom server URL: https, or http only for a local test server. Normalized without trailing slash. */
export function normalizeServer(input: string): string {
  const u = new URL(input.trim());
  const local = LOCAL_HOST.test(u.hostname);
  if (!(u.protocol === "https:" || (u.protocol === "http:" && local))) throw new Error(`Blossom server must be https:// (${input})`);
  if (u.username || u.password || u.search || u.hash) throw new Error(`no credentials/query/fragment allowed (${input})`);
  return (u.origin + u.pathname).replace(/\/+$/, "");
}

/** Relay URL: wss, or ws only for a local test relay. */
export function normalizeRelayUrl(input: string): string {
  const u = new URL(input.trim());
  const local = LOCAL_HOST.test(u.hostname);
  if (!(u.protocol === "wss:" || (u.protocol === "ws:" && local))) throw new Error(`relay must be wss:// (${input})`);
  if (u.username || u.password || u.hash) throw new Error(`no credentials/fragment allowed (${input})`);
  return u.href.replace(/\/$/, "");
}

/** Parse a whitespace/newline separated list, de-duplicated, order kept. */
export function parseList(text: string, norm: (s: string) => string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[\s,]+/).filter(Boolean)) {
    const v = norm(raw);
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

export function serverHost(server: string): string {
  return new URL(server).host.toLowerCase();
}

/** BUD-02 upload authorization for one server (scoped by the BUD-11 server tag). */
export function uploadAuthTemplate(sha256: string, server: string, now: number): Template {
  return {
    kind: UPLOAD_AUTH_KIND,
    created_at: now,
    tags: [["t", "upload"], ["x", sha256], ["expiration", String(now + UPLOAD_AUTH_TTL)], ["server", serverHost(server)]],
    content: "Upload nostr-yo napplet index.html",
  };
}

/** The napplet manifest (app registration) with the confirmed Blossom servers appended. */
export function manifestTemplate(m: ManifestFile, servers: string[], now: number): Template {
  const base = m.tags.filter((t) => t[0] !== "server").map((t) => [...t]);
  return { kind: NAPPLET_KIND_NAMED, created_at: now, tags: [...base, ...servers.map((s) => ["server", s])], content: m.content };
}

/** The signer must return exactly the template, by the confirmed pubkey, with a valid id/sig. */
export function checkSigned(signed: unknown, requested: Template, expectedPubkey: string): string[] {
  if (!verifyEventSignature(signed)) return ["id or signature is invalid"];
  const e = signed as Signed;
  const p: string[] = [];
  if (e.pubkey !== expectedPubkey) p.push("signed by a different pubkey than the confirmed publisher");
  if (e.kind !== requested.kind) p.push("kind differs from the request");
  if (e.created_at !== requested.created_at) p.push("created_at differs from the request");
  if (e.content !== requested.content) p.push("content differs from the request");
  if (JSON.stringify(e.tags) !== JSON.stringify(requested.tags)) p.push("tags differ from the request");
  return p;
}

export function checkPublisher(pk: unknown): string {
  if (typeof pk !== "string" || !isValidXOnlyPubkey(pk)) throw new Error("NIP-07 getPublicKey returned an invalid pubkey");
  return pk;
}

/** BUD-11 "Nostr" auth header: base64url without padding of the signed event JSON. */
export function authHeader(signed: Signed): string {
  const bytes = new TextEncoder().encode(JSON.stringify(signed));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return "Nostr " + btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** BUD-02 blob descriptor must name the exact blob. */
export function checkDescriptor(d: unknown, sha256: string): string | null {
  if (typeof d !== "object" || d === null) return "invalid blob descriptor";
  const h = (d as { sha256?: unknown }).sha256;
  if (typeof h !== "string") return "blob descriptor has no sha256";
  return h.toLowerCase() === sha256 ? null : `stored sha256 ${h} != ${sha256}`;
}

/** naddr-like display string for the registration address. */
export const addressOf = (pubkey: string, d: string) => `${NAPPLET_KIND_NAMED}:${pubkey}:${d}`;
