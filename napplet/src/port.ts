// Napplet capability boundary for nostr-yo.
//
// The napplet never opens a WebSocket, never sees a key and never uses
// browser storage. Everything goes through the shell (NIP-5D runtime) via the
// NAP domains below. `YoPort` is a small interface so the Yo controller can be
// unit-tested with a mock shell; `sdkPort()` is the real implementation on top
// of @napplet/sdk (identity / outbox / resource).
import { identity, outbox, resource } from "@napplet/sdk";

export type Filter = Record<string, unknown>;

export interface PortEvent {
  /** raw event from the shell (re-verified by the caller; never trusted as-is) */
  event: unknown;
  /** advisory relay URLs where the shell saw the event */
  relayHints: string[];
}

export interface PortQueryResult {
  events: PortEvent[];
  incomplete: boolean;
  error: string;
}

export interface PortPublishResult {
  ok: boolean;
  /** the event as signed by the shell (checked by the caller) */
  event?: unknown;
  error?: string;
  relays?: Record<string, boolean>;
}

export interface Closeable { close(): void }

export interface YoPort {
  /** which optional domains the shell provided */
  readonly has: { identity: boolean; outbox: boolean; resource: boolean };
  /** current shell user pubkey ("" when signed out) */
  getPublicKey(): Promise<string>;
  /** shell-pushed account changes ("" on sign-out) */
  onIdentityChanged(cb: (pubkey: string) => void): Closeable | null;
  /** shell user's follow list (kind 3 p tags), or null if unsupported */
  getFollows(): Promise<string[] | null>;
  /** shell relay plan: direction "read" = pubkey's write (outbox) relays, "write" = pubkey's read (inbox) relays */
  relayPlan(pubkey: string, direction: "read" | "write"): Promise<{ relays: string[]; source: string }>;
  query(filters: Filter[], opts: { authors?: string[]; relays?: string[]; timeoutMs?: number }): Promise<PortQueryResult>;
  subscribe(filters: Filter[], opts: { authors?: string[]; relays?: string[] }, onEvent: (e: PortEvent) => void, onClosed: (reason: string) => void): Closeable;
  /** ask the shell to sign + publish an unsigned template */
  publish(template: { kind: number; created_at: number; tags: string[][]; content: string }, opts: { toOutbox?: boolean; toInboxes?: string[]; relays?: string[] }): Promise<PortPublishResult>;
  /** fetch image bytes through the shell (NAP-RESOURCE), or null if unavailable */
  imageBytes(url: string): Promise<Blob> | null;
}

function hints(sidecar: unknown): string[] {
  const h = (sidecar as { relayHints?: unknown } | undefined)?.relayHints;
  return Array.isArray(h) ? h.filter((x): x is string => typeof x === "string").slice(0, 8) : [];
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

type NappletWindow = Window & { napplet?: Partial<Record<"identity" | "outbox" | "resource", unknown>> };

/** Real shell port over @napplet/sdk. Domains are feature-gated by presence. */
export function sdkPort(): YoPort {
  const w = window as NappletWindow;
  const has = {
    identity: Boolean(w.napplet?.identity),
    outbox: Boolean(w.napplet?.outbox),
    resource: Boolean(w.napplet?.resource),
  };
  return {
    has,
    async getPublicKey() {
      if (!has.identity) return "";
      const pk = await identity.getPublicKey();
      return typeof pk === "string" ? pk : "";
    },
    onIdentityChanged(cb) {
      if (!has.identity) return null;
      return identity.onChanged((pk: string) => cb(typeof pk === "string" ? pk : ""));
    },
    async getFollows() {
      if (!has.identity) return null;
      try {
        const v = await identity.getFollows();
        return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null;
      } catch {
        return null;
      }
    },
    async relayPlan(pubkey, direction) {
      if (!has.outbox) return { relays: [], source: "unavailable" };
      try {
        const plan = (await outbox.resolveRelays({ pubkey, direction })) as { relays?: unknown; source?: unknown };
        const relays = Array.isArray(plan?.relays) ? plan.relays.filter((x): x is string => typeof x === "string").slice(0, 8) : [];
        return { relays, source: typeof plan?.source === "string" ? plan.source : "" };
      } catch {
        return { relays: [], source: "error" };
      }
    },
    async query(filters, opts) {
      if (!has.outbox) return { events: [], incomplete: true, error: "outbox unavailable" };
      try {
        const res = await outbox.query(filters as never, opts);
        return {
          events: (res.events ?? []).map((r) => ({ event: r.event, relayHints: hints(r.sidecar) })),
          incomplete: !!res.incomplete,
          error: res.error ?? "",
        };
      } catch (e) {
        return { events: [], incomplete: true, error: errMsg(e) };
      }
    },
    subscribe(filters, opts, onEvent, onClosed) {
      if (!has.outbox) { onClosed("outbox unavailable"); return { close() {} }; }
      const sub = outbox.subscribe(filters as never, opts);
      sub.on("event", (r) => onEvent({ event: r.event, relayHints: hints(r.sidecar) }));
      sub.on("closed", (reason?: string) => onClosed(reason ?? ""));
      return { close: () => sub.close() };
    },
    async publish(template, opts) {
      if (!has.outbox) return { ok: false, error: "outbox unavailable" };
      try {
        const r = await outbox.publish(template, opts);
        return { ok: !!r.ok, event: r.event, error: r.error, relays: r.relays };
      } catch (e) {
        return { ok: false, error: errMsg(e) };
      }
    },
    imageBytes(url) {
      if (!has.resource) return null;
      return resource.bytes(url);
    },
  };
}
