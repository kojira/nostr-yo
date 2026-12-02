// nostr-yo napplet UI. All untrusted text is rendered via textContent only.
// Account = the shell user (NAP-IDENTITY, read-only); no login/logout/relay UI here.
import "../../web/style.css";
import "./napplet.css";
import logoUrl from "../../web/yo.png";
import { parsePubkey, shortNpub, toNpub } from "../../src/yo.js";
import { searchFollows } from "../../src/follows.js";
import { formatWhen } from "../../src/session.js";
import { YoController } from "./controller.js";
import { applyStatic, detectLang, getLang, setLang, t } from "../../src/i18n.js";
import { iconButton } from "../../src/icons.js";
import { sdkPort, type YoPort } from "./port.js";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => $(id) as HTMLInputElement;
function el(tag: string, cls?: string, text?: string): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

($("logo-img") as HTMLImageElement).src = logoUrl; // inlined data: URL (no network)

const port: YoPort = sdkPort();
let scheduled = false;
// Test builds may override the relay hints (e.g. a local mock relay) so a live-shell
// test never touches the production relays. Production builds use DEFAULT_RELAYS.
const hintOverride = String(import.meta.env.VITE_YO_RELAY_HINTS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
const ctl = new YoController(port, () => schedule(), hintOverride.length ? { relayHints: hintOverride } : {});
ctl.onNewYo = () => bounce();

function schedule() {
  if (scheduled) return;
  scheduled = true;
  setTimeout(() => { scheduled = false; render(); }, 40);
}

let tab: "in" | "out" = "in";
let inboxShown = 5;
let sentShown = 5;
let selected: { pubkey: string; label: string } | null = null;
let lastAccount = "";
const openDetails = new Set<string>();

// ---------------------------------------------------------------- avatars (NAP-RESOURCE only)
const AVATAR_COLORS = ["#7b2ff7", "#f107a3", "#1aa260", "#e67e22", "#2d7ff9", "#c0392b", "#16a085", "#8e44ad"];
/** url -> object URL ("" = failed / unavailable). Bytes come only from the shell. */
const avatarCache = new Map<string, string>();
const avatarPending = new Set<string>();
let avatarInFlight = 0;
const avatarQueue: string[] = [];

function pumpAvatars() {
  while (avatarInFlight < 3 && avatarQueue.length) {
    const url = avatarQueue.shift()!;
    const p = port.imageBytes(url);
    if (!p) { avatarCache.set(url, ""); avatarPending.delete(url); continue; }
    avatarInFlight++;
    p.then((blob) => {
      avatarCache.set(url, blob.type.startsWith("image/") && blob.size > 0 ? URL.createObjectURL(blob) : "");
    }).catch(() => avatarCache.set(url, "")).finally(() => {
      avatarInFlight--;
      avatarPending.delete(url);
      schedule();
      pumpAvatars();
    });
  }
}

function letterAvatar(pubkey: string, name: string): HTMLElement {
  const d = el("span", "avatar letter", ([...name.trim()][0] ?? "?").toUpperCase());
  d.style.background = AVATAR_COLORS[parseInt(pubkey.slice(0, 2), 16) % AVATAR_COLORS.length]!;
  d.setAttribute("aria-hidden", "true");
  return d;
}

function avatar(pubkey: string, picture: string, name: string): HTMLElement {
  if (!picture || !port.has.resource) return letterAvatar(pubkey, name);
  const cached = avatarCache.get(picture);
  if (cached === undefined) {
    if (!avatarPending.has(picture)) { avatarPending.add(picture); avatarQueue.push(picture); pumpAvatars(); }
    return letterAvatar(pubkey, name);
  }
  if (!cached) return letterAvatar(pubkey, name);
  const img = document.createElement("img");
  img.className = "avatar";
  img.alt = "";
  img.width = 38;
  img.height = 38;
  img.decoding = "async";
  img.onerror = () => { img.replaceWith(letterAvatar(pubkey, name)); };
  img.src = cached; // blob: URL from shell-fetched bytes
  return img;
}

function nameOf(pk: string): { name: string; picture: string; state: string } {
  const { profile, state } = ctl.profile(pk);
  return { name: profile ? (profile.displayName || profile.name) : "", picture: profile?.picture ?? "", state };
}

function chevron(): HTMLElement {
  const c = el("span", "chev", "▾");
  c.setAttribute("aria-hidden", "true");
  return c;
}

function bounce() {
  const b = $("logo");
  b.classList.remove("bounce");
  void b.offsetWidth;
  b.classList.add("bounce");
}

// ---------------------------------------------------------------- render
function render() {
  if (ctl.account !== lastAccount) onAccountSwitch();
  renderAccount();
  renderInbox();
  renderSent();
  renderFollowState();
  renderSearch();
  renderMainNote();
  setSendingUi(ctl.sending);
}

function onAccountSwitch() {
  lastAccount = ctl.account;
  openDetails.clear();
  inboxShown = 5;
  sentShown = 5;
  clearSelection(true);
  setTab("in");
}

function renderAccount() {
  const loggedIn = !!ctl.account;
  document.body.classList.toggle("logged-in", loggedIn);
  $("auth").hidden = loggedIn;
  $("sendbox").hidden = !loggedIn;
  $("inbox-card").hidden = !loggedIn;
  const caps = $("caps");
  const missing = (["identity", "outbox"] as const).filter((d) => !port.has[d]);
  caps.hidden = missing.length === 0;
  caps.textContent = missing.length ? t("nap.caps", { caps: missing.join(" / ") }) : "";
  const acc = $("account");
  if (!loggedIn) {
    acc.hidden = true;
    acc.replaceChildren();
    $("auth-note").textContent = !port.has.identity ? t("nap.noIdentity") : ctl.identityKnown ? t("nap.connect") : t("nap.checking");
    return;
  }
  ctl.want([ctl.account]);
  const { name, picture } = nameOf(ctl.account);
  const label = el("span", "acc-name sr", name || t("me"));
  acc.title = `${name || t("me")}\n${toNpub(ctl.account)}`;
  acc.replaceChildren(avatar(ctl.account, picture, name || "?"), label);
  acc.hidden = false;
}

function rowFor(kind: "in" | "out", pk: string, evId: string, createdAt: number, extra?: string): HTMLElement {
  const li = el("li", kind === "in" ? "yo-item" : "yo-item sent-item");
  li.dataset.id = evId;
  li.dataset.to = pk;
  const key = kind === "in" ? `in:${evId}` : `s:${evId}`;
  const { name, picture, state } = nameOf(pk);
  const detId = `det-${key.replace(":", "-")}`;
  const open = openDetails.has(key);
  const who = el("button", "who") as HTMLButtonElement;
  who.type = "button";
  who.dataset.focusKey = `who:${key}`;
  who.setAttribute("aria-expanded", String(open));
  who.setAttribute("aria-controls", detId);
  who.append(avatar(pk, picture, name));
  const tx = el("span", "who-text");
  tx.append(el("span", name ? "from-name" : "from-name none", name || (state === "pending" ? t("loading") : t("noName"))));
  const when = el("time", "when", formatWhen(createdAt));
  when.setAttribute("datetime", new Date(createdAt * 1000).toISOString());
  tx.append(when);
  who.append(tx, chevron());
  // Recipient = verified author (inbox) or the single verified p tag of my own Yo (sent).
  const btn = el("button", "yo-back") as HTMLButtonElement;
  btn.type = "button";
  btn.dataset.to = pk;
  btn.dataset.focusKey = `btn:${key}`;
  iconButton(btn, kind === "in" ? "reply" : "again", t(kind === "in" ? "row.back" : "row.again", { name: name || t("row.someone") }), "Yo!");
  btn.disabled = ctl.sending;
  btn.onclick = () => { void ctl.send(pk, key); };
  const ns = ctl.notes.get(key);
  const note = el("span", `row-note ${ns?.kind ?? ""}`, ns?.text ?? "");
  note.hidden = !ns;
  const det = el("div", "detail");
  det.id = detId;
  det.hidden = !open;
  det.append(el("code", "from-npub", toNpub(pk)));
  if (extra) det.append(el("div", undefined, extra));
  who.onclick = () => {
    const next = !openDetails.has(key);
    if (next) openDetails.add(key); else openDetails.delete(key);
    who.setAttribute("aria-expanded", String(next));
    det.hidden = !next;
  };
  li.append(who, btn, note, det);
  return li;
}

function keepFocus(ul: HTMLElement, fn: () => void) {
  const a = document.activeElement as HTMLElement | null;
  const key = a && ul.contains(a) ? a.dataset.focusKey : undefined;
  fn();
  if (key) ul.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`)?.focus();
}

function moreButton(panel: HTMLElement, total: number, shown: number, onMore: () => void) {
  let more = panel.querySelector<HTMLButtonElement>("button.more");
  if (total > shown && shown < 100) {
    if (!more) {
      more = el("button", "more", "") as HTMLButtonElement;
      more.type = "button";
      panel.append(more);
    }
    more.onclick = onMore;
    more.textContent = t("more", { n: total });
  } else more?.remove();
}

function renderInbox() {
  const ul = $("inbox");
  if (!ctl.account) { ul.replaceChildren(); return; }
  const rows = ctl.received.slice(0, Math.min(inboxShown, 100));
  ctl.want(rows.map((y) => y.ev.pubkey));
  keepFocus(ul, () => ul.replaceChildren(...rows.map((y) => rowFor("in", y.ev.pubkey, y.ev.id, y.ev.created_at, y.ours ? undefined : t("row.otherApp", { host: y.emojiHost })))));
  const note = $("inbox-note");
  note.textContent = ctl.received.length ? "" : ctl.inboxLoaded ? t("inbox.empty") : t("loading");
  note.hidden = ctl.received.length > 0;
  moreButton($("panel-in"), ctl.received.length, rows.length, () => { inboxShown = Math.min(inboxShown + 20, 100); render(); });
}

function renderSent() {
  const ul = $("sent");
  if (!ctl.account) { ul.replaceChildren(); return; }
  const rows = ctl.sent.slice(0, Math.min(sentShown, 100));
  if (tab === "out") ctl.want(rows.map((y) => y.to));
  keepFocus(ul, () => ul.replaceChildren(...rows.map((y) => rowFor("out", y.to, y.ev.id, y.ev.created_at))));
  const note = $("sent-note");
  note.textContent = ctl.sent.length ? "" : ctl.sentLoaded ? t("sent.empty") : t("loading");
  note.hidden = ctl.sent.length > 0;
  moreButton($("panel-out"), ctl.sent.length, rows.length, () => { sentShown = Math.min(sentShown + 20, 100); render(); });
}

function setTab(t: "in" | "out", focus = false) {
  tab = t;
  for (const [k, id] of [["in", "tab-in"], ["out", "tab-out"]] as const) {
    const b = $(id);
    const on = k === t;
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
    if (on && focus) b.focus();
  }
  $("panel-in").hidden = t !== "in";
  $("panel-out").hidden = t !== "out";
  if (t === "out") renderSent();
}

// ---------------------------------------------------------------- send form
function renderMainNote() {
  const s = $("status");
  const n = ctl.notes.get("main");
  s.hidden = !n;
  s.textContent = n?.text ?? "";
  s.className = `status ${n?.kind ?? "info"}`;
  const det = $("send-detail");
  const relays = ctl.lastRelays;
  if (!relays || !Object.keys(relays).length) { det.hidden = true; return; }
  const ul = $("send-results");
  ul.replaceChildren(...Object.entries(relays).slice(0, 20).map(([url, ok]) => {
    const li = el("li", ok ? "ok" : "err");
    li.append(el("span", "url", url), el("span", "res", ok ? t("res.ok") : t("res.fail")));
    return li;
  }));
  det.hidden = false;
}

function setSendingUi(on: boolean) {
  ($("send") as HTMLButtonElement).disabled = on;
  document.querySelectorAll<HTMLButtonElement>("button.yo-back").forEach((b) => (b.disabled = on));
}

async function sendFromForm() {
  let to: string;
  if (selected) to = selected.pubkey;
  else {
    const v = input("search").value.trim();
    if (!v) { ctl.notes.set("main", { text: t("err.pickTo"), kind: "err" }); render(); return; }
    try { to = parsePubkey(v); } catch { ctl.notes.set("main", { text: t("err.badTo"), kind: "err" }); render(); return; }
  }
  const ok = await ctl.send(to, "main");
  if (ok) { clearSelection(true); bounce(); }
}

function renderFollowState() {
  const fs = $("follow-state");
  let msg = "";
  let bad = false;
  switch (ctl.followPhase) {
    case "loading": case "profiles": msg = t("follow.loading"); break;
    case "failed": msg = t("follow.failed"); bad = true; break;
    case "none": msg = t("follow.none"); break;
  }
  fs.textContent = msg;
  fs.className = bad ? "small bad" : "small";
  fs.hidden = !msg;
}

let lastSearchKey = "";
function renderSearch(force = false) {
  const ul = $("search-results");
  const q = input("search").value;
  const key = `${q}|${ctl.followPhase}|${ctl.profileMap().size}|${selected?.pubkey ?? ""}|${avatarCache.size}`;
  if (!force && key === lastSearchKey) return;
  lastSearchKey = key;
  if (!q.trim() || selected || !ctl.account) { ul.replaceChildren(); return; }
  let manual: string | null = null;
  try { manual = parsePubkey(q); } catch { /* not a key */ }
  if (manual) {
    ctl.want([manual]);
    const { name, picture } = nameOf(manual);
    const li = el("li");
    li.append(pickButton(manual, name || t("thisNpub"), picture, name ? "" : shortNpub(manual), !!name));
    ul.replaceChildren(li);
    return;
  }
  if (!ctl.follows.length) {
    ul.replaceChildren(...(ctl.followPhase === "loading" || ctl.followPhase === "profiles" ? [] : [el("li", "none", t("search.noCandidates"))]));
    return;
  }
  const rows = searchFollows(q, ctl.follows, ctl.profileMap(), 30);
  if (!rows.length) { ul.replaceChildren(el("li", "none", ctl.followPhase === "profiles" ? t("search.notFoundLoading") : t("search.notFound"))); return; }
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.label, (counts.get(r.label) ?? 0) + 1);
  ul.replaceChildren(...rows.map((r) => {
    const li = el("li");
    const sub = (counts.get(r.label) ?? 0) > 1 || !r.hasProfile ? shortNpub(r.pubkey) : (r.nip05 || (r.name && r.name !== r.label ? `@${r.name}` : ""));
    li.append(pickButton(r.pubkey, r.label, r.picture, sub, r.hasProfile));
    return li;
  }));
}

function pickButton(pubkey: string, label: string, picture: string, sub: string, hasProfile: boolean): HTMLElement {
  const b = el("button", "pick") as HTMLButtonElement;
  b.type = "button";
  b.dataset.pubkey = pubkey;
  b.append(avatar(pubkey, picture, hasProfile ? label : ""));
  const tx = el("span", "pick-text");
  tx.append(el("span", hasProfile ? "pick-name" : "pick-name none", label));
  if (sub) tx.append(el("span", "pick-sub", sub));
  b.append(tx);
  b.onclick = () => selectRecipient(pubkey, label, picture);
  return b;
}

function selectRecipient(pubkey: string, label: string, picture: string) {
  selected = { pubkey, label };
  const box = $("selected");
  box.replaceChildren(avatar(pubkey, picture, label), el("span", "sel-name", label));
  box.dataset.pubkey = pubkey;
  const x = el("button", "rm", "×") as HTMLButtonElement;
  x.type = "button";
  x.setAttribute("aria-label", t("unselect"));
  x.title = t("unselect");
  x.onclick = () => { clearSelection(true); input("search").focus(); };
  box.append(x);
  box.hidden = false;
  input("search").value = "";
  input("search").hidden = true;
  updateSendLabel();
  renderSearch(true);
}

function clearSelection(clearField: boolean) {
  selected = null;
  const box = $("selected");
  box.hidden = true;
  box.replaceChildren();
  delete box.dataset.pubkey;
  input("search").hidden = false;
  if (clearField) input("search").value = "";
  updateSendLabel();
  renderSearch(true);
}

function updateSendLabel() {
  const b = $("send");
  const l = selected ? t("send.labelTo", { name: selected.label }) : t("send.label");
  b.setAttribute("aria-label", l);
  b.title = l;
}

// ---------------------------------------------------------------- language
// No storage in the napplet (sandbox): browser language, with an in-page toggle.
function applyLang() {
  document.documentElement.lang = getLang();
  applyStatic(document);
  iconButton($("tab-in"), "inbox", t("tab.in"));
  iconButton($("tab-out"), "sent", t("tab.out"));
  updateSendLabel();
}

// ---------------------------------------------------------------- init
setLang(detectLang(navigator.languages?.length ? navigator.languages : [navigator.language]));
applyLang();
$("lang-btn").onclick = () => { setLang(getLang() === "ja" ? "en" : "ja"); applyLang(); lastSearchKey = ""; render(); };
$("send").onclick = () => { void sendFromForm(); };
$("tab-in").onclick = () => setTab("in");
$("tab-out").onclick = () => setTab("out");
$("tabs").onkeydown = (e) => {
  if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") {
    e.preventDefault();
    setTab(e.key === "Home" ? "in" : e.key === "End" ? "out" : tab === "in" ? "out" : "in", true);
  }
};
const s = input("search");
let searchTimer: ReturnType<typeof setTimeout> | undefined;
s.oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => renderSearch(true), 120); };
s.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); void sendFromForm(); } };
window.addEventListener("pagehide", () => ctl.stop(), { once: true });

render();
void ctl.start();
