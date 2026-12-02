// nostr-yo napplet controller (no DOM). Reuses the Web variant's protocol core
// (../../src/yo.ts, follows.ts) unchanged; only the transport differs:
//   Web:     NIP-07 window.nostr + own WebSocket relay pool + localStorage
//   Napplet: shell identity (read-only) + shell outbox (query/subscribe/publish,
//            shell signs) + optional shell resource for avatar bytes
// All relay data is untrusted and re-verified here (signature + SPEC rules),
// even though the shell also validates.
import {
  buildYo,
  checkSignedYo,
  isHex64,
  isValidXOnlyPubkey,
  normalizeRelay,
  parseIncomingYo,
  parseSentYo,
  pickLatestProfile,
  profileFilter,
  sentYoFilter,
  shortNpub,
  yoFilter,
  type IncomingYo,
  type SentYo,
} from "../../src/yo.js";
import { AUTHORS_PER_REQ, chunk, extractFollows, newerProfile, parseProfile, pickLatest, type FollowProfile } from "../../src/follows.js";
import { DEFAULT_RELAYS } from "../../src/config.js";
import { getLang, t } from "../../src/i18n.js";
import type { Closeable, PortEvent, YoPort } from "./port.js";

export type NoteKind = "info" | "ok" | "err";
export interface Note { text: string; kind: NoteKind }
export type FollowPhase = "idle" | "loading" | "profiles" | "ready" | "none" | "failed";
export type LookupState = "pending" | "found" | "none" | "failed";

export interface ControllerOptions {
  /**
   * Relay hints passed to the shell for reads and publishes, so Yo sent/read by
   * the Web variant (which uses these relays) stay reachable. Hints only: the
   * shell validates and may ignore them. Not user-managed in the napplet.
   */
  relayHints?: readonly string[];
  now?: () => number;
  /** profile lookup batching delay (ms) */
  batchMs?: number;
}

const MAX_LIST = 500;
const MAX_PARALLEL = 2;

/** First usable wss:// hint (used as the e/p relay hint, like the Web variant's relay URL). */
export function relayHintOf(hints: string[]): string {
  for (const h of hints) {
    try { return normalizeRelay(h); } catch { /* skip */ }
  }
  return "";
}

function short(s: unknown, n = 160): string {
  return String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, n);
}

export class YoController {
  account = "";
  /** identity domain answered at least once */
  identityKnown = false;
  received: IncomingYo[] = [];
  sent: SentYo[] = [];
  inboxLoaded = false;
  sentLoaded = false;
  follows: string[] = [];
  followPhase: FollowPhase = "idle";
  followsTruncated = false;
  sending = false;
  notes = new Map<string, Note>();
  /** last relay outcome map from the shell (display only) */
  lastRelays: Record<string, boolean> | null = null;

  private gen = 0;
  private seen = new Set<string>();
  private sentSeen = new Set<string>();
  private subs: Closeable[] = [];
  private profiles = new Map<string, FollowProfile>();
  private lookup = new Map<string, LookupState>();
  private queue = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private identitySub: Closeable | null = null;
  private readonly hints: string[];
  private readonly now: () => number;
  private readonly batchMs: number;
  onNewYo: (y: IncomingYo) => void = () => {};

  constructor(private port: YoPort, private onChange: () => void, opts: ControllerOptions = {}) {
    this.hints = [...(opts.relayHints ?? DEFAULT_RELAYS)];
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.batchMs = opts.batchMs ?? 300;
  }

  // ------------------------------------------------------------ account
  async start(): Promise<void> {
    this.identitySub = this.port.onIdentityChanged((pk) => { this.identityKnown = true; if (pk !== this.account) this.setAccount(pk); });
    let pk = "";
    try { pk = await this.port.getPublicKey(); } catch { pk = ""; }
    this.identityKnown = true;
    if (pk !== this.account) this.setAccount(pk);
    else this.onChange();
  }

  stop(): void {
    this.identitySub?.close();
    this.setAccount("");
  }

  /** Shell user changed (or signed out). Everything account-scoped is dropped. */
  setAccount(pk: string): void {
    const valid = isHex64(pk) && isValidXOnlyPubkey(pk) ? pk : "";
    this.gen++;
    for (const s of this.subs) { try { s.close(); } catch { /* ignore */ } }
    this.subs = [];
    this.account = valid;
    this.received = []; this.seen = new Set();
    this.sent = []; this.sentSeen = new Set();
    this.inboxLoaded = false; this.sentLoaded = false;
    this.follows = []; this.followPhase = "idle"; this.followsTruncated = false;
    this.notes.clear();
    this.lastRelays = null;
    this.onChange();
    if (!valid) return;
    const gen = this.gen;
    this.openFeeds(valid, gen);
    void this.loadFollows(valid, gen);
  }

  private alive(gen: number): boolean { return gen === this.gen; }

  // ------------------------------------------------------------ inbox / sent
  private openFeeds(me: string, gen: number): void {
    const relays = this.hints;
    // One-shot query gives a "loaded" point (outbox subscriptions have no EOSE); the
    // live subscription then streams new events. Duplicates are dropped by id.
    void this.port.query([yoFilter(me)], { relays, timeoutMs: 8000 }).then((r) => {
      if (!this.alive(gen)) return;
      for (const e of r.events) this.onIncoming(e, me, gen, false);
      this.inboxLoaded = true;
      this.onChange();
    });
    void this.port.query([sentYoFilter(me)], { authors: [me], relays, timeoutMs: 8000 }).then((r) => {
      if (!this.alive(gen)) return;
      for (const e of r.events) this.addSent(e.event, me, gen);
      this.sentLoaded = true;
      this.onChange();
    });
    const since = this.now() - 60;
    const live = (f: Record<string, unknown>) => { const { limit: _l, ...rest } = f; return { ...rest, since }; };
    this.subs.push(this.port.subscribe([live(yoFilter(me))], { relays }, (e) => this.onIncoming(e, me, gen, true), () => {}));
    this.subs.push(this.port.subscribe([live(sentYoFilter(me))], { authors: [me], relays }, (e) => this.addSent(e.event, me, gen), () => {}));
  }

  private onIncoming(e: PortEvent, me: string, gen: number, live: boolean): void {
    if (!this.alive(gen)) return;
    const id = (e.event as { id?: unknown })?.id;
    if (typeof id === "string" && this.seen.has(id)) return;
    const yo = parseIncomingYo(e.event, me, this.now());
    if (typeof id === "string") this.seen.add(id);
    if (!yo) return;
    this.received.push(yo);
    this.received.sort((a, b) => b.ev.created_at - a.ev.created_at);
    if (this.received.length > MAX_LIST) this.received.length = MAX_LIST;
    this.onChange();
    if (live && this.received[0]?.ev.id === yo.ev.id && yo.ev.created_at > this.now() - 60) this.onNewYo(yo);
  }

  private addSent(ev: unknown, me: string, gen: number): void {
    if (!this.alive(gen)) return;
    const id = (ev as { id?: unknown })?.id;
    if (typeof id === "string" && this.sentSeen.has(id)) return;
    const yo = parseSentYo(ev, me, this.now());
    if (typeof id === "string") this.sentSeen.add(id);
    if (!yo) return;
    this.sent.push(yo);
    this.sent.sort((a, b) => b.ev.created_at - a.ev.created_at);
    if (this.sent.length > MAX_LIST) this.sent.length = MAX_LIST;
    this.onChange();
  }

  // ------------------------------------------------------------ follows + profiles
  private async loadFollows(me: string, gen: number): Promise<void> {
    this.followPhase = "loading";
    this.onChange();
    let pks: string[] | null = await this.port.getFollows();
    if (!this.alive(gen)) return;
    if (pks) {
      const seen = new Set<string>();
      pks = pks.map((p) => p.toLowerCase()).filter((p) => isHex64(p) && p !== me && !seen.has(p) && (seen.add(p), true));
    }
    if (!pks || pks.length === 0) {
      // Shell did not provide follows: read my own kind 3 through outbox instead.
      const q = await this.port.query([{ kinds: [3], authors: [me], limit: 1 }], { authors: [me], relays: this.hints, timeoutMs: 10000 });
      if (!this.alive(gen)) return;
      const k3 = pickLatest(q.events.map((e) => e.event), 3, me);
      if (!k3) { this.followPhase = q.events.length === 0 && q.error ? "failed" : "none"; this.onChange(); return; }
      const ex = extractFollows(k3, me);
      pks = ex.pubkeys;
      this.followsTruncated = ex.truncated;
    }
    if (!pks.length) { this.followPhase = "none"; this.onChange(); return; }
    this.follows = pks.slice(0, 5000);
    this.followPhase = "profiles";
    this.onChange();
    const missing = this.follows.filter((pk) => !this.profiles.has(pk));
    const chunks = chunk(missing, AUTHORS_PER_REQ);
    let next = 0;
    const worker = async () => {
      while (next < chunks.length) {
        const c = chunks[next++]!;
        await this.fetchProfiles(c, gen);
        if (!this.alive(gen)) return;
        this.onChange();
      }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, chunks.length) }, worker));
    if (!this.alive(gen)) return;
    this.followPhase = "ready";
    this.onChange();
  }

  /** Returns true if the shell answered (even with zero events). */
  private async fetchProfiles(pks: string[], gen: number): Promise<boolean> {
    const q = await this.port.query([{ kinds: [0], authors: pks }], { authors: pks, relays: this.hints, timeoutMs: 12000 });
    if (!this.alive(gen)) return false;
    const wanted = new Set(pks);
    for (const e of q.events) {
      const pk = (e.event as { pubkey?: unknown })?.pubkey;
      if (typeof pk !== "string" || !wanted.has(pk)) continue;
      const p = parseProfile(e.event, pk);
      if (p) { this.profiles.set(pk, newerProfile(this.profiles.get(pk), p)); this.lookup.set(pk, "found"); }
    }
    return !(q.events.length === 0 && q.error);
  }

  /** Name shown in the approve prompt: profile name, else short npub. */
  recipientLabel(pk: string): string {
    const p = this.profile(pk).profile;
    return (p && (p.displayName || p.name)) || shortNpub(pk);
  }

  profile(pk: string): { profile: FollowProfile | undefined; state: LookupState } {
    const p = this.profiles.get(pk);
    if (p) return { profile: p, state: "found" };
    return { profile: undefined, state: this.lookup.get(pk) ?? "pending" };
  }

  profileMap(): Map<string, FollowProfile> { return this.profiles; }

  /** Batch lookups for unknown authors (each at most once per session). */
  want(pks: Iterable<string>): void {
    for (const pk of pks) {
      if (!isHex64(pk) || this.profiles.has(pk) || this.lookup.has(pk)) continue;
      this.lookup.set(pk, "pending");
      this.queue.add(pk);
    }
    if (this.queue.size && !this.timer) this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, this.batchMs);
  }

  private async flush(): Promise<void> {
    const batch = [...this.queue];
    this.queue.clear();
    const gen = this.gen;
    let answered = false;
    for (const c of chunk(batch, AUTHORS_PER_REQ)) answered = (await this.fetchProfiles(c, gen)) || answered;
    for (const pk of batch) if (!this.profiles.has(pk)) this.lookup.set(pk, answered ? "none" : "failed");
    this.onChange();
  }

  // ------------------------------------------------------------ send
  /**
   * Publish routing, decided before the single signing request:
   * - my NIP-65 write relays when the shell knows them (toOutbox), else not required;
   * - the recipient's NIP-65 read relays as candidates (not "required": a missing
   *   recipient relay list must not block the Yo);
   * - the Yo relay hints (the Web variant's relays) as extra candidates, so the
   *   Web variant and this napplet see each other's Yo.
   */
  async publishRoute(me: string, to: string): Promise<{ toOutbox: boolean; relays: string[] }> {
    const [mine, theirs] = await Promise.all([this.port.relayPlan(me, "read"), this.port.relayPlan(to, "write")]);
    const relays: string[] = [];
    for (const r of [...(theirs.source === "nip65" ? theirs.relays : []), ...this.hints]) if (!relays.includes(r)) relays.push(r);
    return { toOutbox: mine.source === "nip65" && mine.relays.length > 0, relays: relays.slice(0, 12) };
  }

  private note(key: string, text: string, kind: NoteKind = "info"): void {
    this.notes.set(key, { text, kind });
    this.onChange();
  }

  /**
   * Shared send path (user tap only), same protocol as the Web variant:
   * newest verified kind 0 of `to` → kind 7 Yo (e/p/k/emoji/t) → shell signs +
   * publishes → strict check of the signed event. Only a matching event is
   * added to the send history. `key` selects where progress is shown
   * ("main" for the form, "in:<id>" / "s:<id>" for rows).
   */
  async send(to: string, key = "main"): Promise<boolean> {
    if (!this.account) { this.note(key, t("nap.signIn"), "err"); return false; }
    if (this.sending) { this.note(key, t("err.busy"), "err"); return false; }
    if (!this.port.has.outbox) { this.note(key, t("nap.noOutbox"), "err"); return false; }
    if (!isHex64(to) || !isValidXOnlyPubkey(to)) { this.note(key, t("nap.badPk"), "err"); return false; }
    const gen = this.gen;
    const mine = this.account;
    this.sending = true;
    this.lastRelays = null;
    try {
      this.note(key, t("nap.checkingProfile"));
      const q = await this.port.query([profileFilter(to)], { authors: [to], relays: this.hints, timeoutMs: 8000 });
      if (!this.alive(gen)) return false;
      const target = pickLatestProfile(q.events.map((e) => ({ ev: e.event, relay: relayHintOf(e.relayHints) })), to);
      if (!target) {
        this.note(key, q.events.length === 0 && q.error ? t("err.relayDown") : t("err.noProfileTo"), "err");
        return false;
      }
      const req = buildYo(target, this.now());
      const route = await this.publishRoute(mine, to);
      if (!this.alive(gen)) return false;
      this.note(key, t("nap.approve", { name: this.recipientLabel(to) }));
      const res = await this.port.publish(structuredClone(req), route);
      if (!this.alive(gen)) { return false; }
      if (res.relays) this.lastRelays = res.relays;
      if (!res.ok) {
        this.note(key, t("nap.failed", { detail: res.error ? (getLang() === "ja" ? `（${short(res.error, 80)}）` : ` (${short(res.error, 80)})`) : "" }), "err");
        return false;
      }
      const problems = checkSignedYo(res.event, req, mine);
      if (problems.length) {
        console.warn("nostr-yo napplet: shell-signed event differs from the request:", problems);
        this.note(key, t("nap.mismatch"), "err");
        return false;
      }
      this.addSent(res.event, mine, gen);
      this.note(key, key.startsWith("in:") ? t("send.backOk") : t("send.ok"), "ok");
      return true;
    } finally {
      this.sending = false;
      this.onChange();
    }
  }
}
