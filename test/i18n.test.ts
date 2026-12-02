import test from "node:test";
import assert from "node:assert/strict";
import { detectLang, parseLang, setLang, t, getLang } from "../src/i18n.js";
import { signerLabel } from "../src/session.js";

test("detectLang follows the first browser language (ja → ja, else en)", () => {
  assert.equal(detectLang(["ja-JP", "en-US"]), "ja");
  assert.equal(detectLang(["ja"]), "ja");
  assert.equal(detectLang(["en-US", "ja"]), "en");
  assert.equal(detectLang(["fr-FR"]), "en");
  assert.equal(detectLang(["jav"]), "en");
  assert.equal(detectLang([]), "en");
  assert.equal(detectLang(undefined), "en");
});

test("parseLang accepts only ja/en", () => {
  assert.equal(parseLang("ja"), "ja");
  assert.equal(parseLang("en"), "en");
  assert.equal(parseLang("de"), null);
  assert.equal(parseLang(null), null);
});

test("t switches language and fills params; default is ja", () => {
  assert.equal(getLang(), "ja");
  assert.equal(t("row.back", { name: "alice" }), "alice に Yo! を返す");
  assert.equal(t("send.signPrompt", { name: "alice" }), "拡張で署名してください（宛先: alice・内容: Yo!）…");
  setLang("en");
  try {
    assert.equal(t("row.back", { name: "alice" }), "Yo! back to alice");
    assert.equal(t("row.again", { name: "bob" }), "Send Yo! to bob again");
    assert.equal(t("send.signPrompt", { name: "alice" }), "Sign in your extension (to: alice, content: Yo!)…");
    assert.equal(t("more", { n: 7 }), "Show more (7 total)");
    assert.equal(signerLabel("ready"), "Ready to send");
    assert.equal(t("relayMsg.okTimeout", { s: 25 }), "Timeout: no OK within 25s (the relay may still have stored it)");
  } finally {
    setLang("ja");
  }
});

test("every en string is non-empty and has the same placeholders as ja", async () => {
  const keys = ["send.signPrompt", "nap.approve", "row.back", "row.again", "send.labelTo", "more", "relay.addFailed", "nap.caps", "nap.failed"] as const;
  for (const k of keys) {
    setLang("ja"); const j = t(k);
    setLang("en"); const e = t(k);
    const ph = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join();
    assert.ok(e.length > 0, k);
    assert.equal(ph(e), ph(j), k);
  }
  setLang("ja");
});
