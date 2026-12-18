import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateGate } from "../../src/core/gate.mjs";
import { parsePrompt } from "../../src/core/prompt-parser.mjs";
import { normalizeExact } from "../../src/core/similarity.mjs";
import { CURSOR_FALLBACK_SENTINEL, sha256Tag } from "../../src/core/types.mjs";

function req(overrides) {
  return {
    editor: "cursor",
    conversationId: "conv-1",
    workspaceRoot: "c:\\repo",
    cwd: "c:\\repo",
    rawPrompt: "",
    invocationNum: 0,
    modelName: "auto",
    ...overrides,
  };
}

describe("gate", () => {
  it("passes non-zero invocationNum and disabled config immediately", () => {
    const p = parsePrompt("this prompt has plenty of words so it would normally translate right away");
    assert.equal(
      evaluateGate(req({ editor: "antigravity", invocationNum: 1, rawPrompt: p.raw }), p, [], { enabled: true }).reason,
      "non_zero_invocation"
    );
    assert.equal(
      evaluateGate(req({ rawPrompt: p.raw }), p, [], { enabled: false }).reason,
      "disabled"
    );
  });

  it("prioritizes /raw bypass over >15 words", () => {
    const text = "/raw please refactor the entire auth pipeline across every module with integration tests and documentation";
    const res = evaluateGate(req({ rawPrompt: text }), parsePrompt(text), [], { enabled: true });
    assert.equal(res.action, "pass_through");
    assert.equal(res.reason, "manual_raw_bypass");
  });

  it("prioritizes pending approval over >15 words so approved rewrites never loop", () => {
    const raw = "make training generalize better please";
    const rewritten =
      "Reduce overfitting (prevent memorizing training data) across all trainer modules and add validation loss early stopping checks before checkpoint export.";
    const record = {
      schemaVersion: 1,
      id: "1_abcd",
      kind: "translation",
      editor: "cursor",
      convKey: "conv_1",
      wsKey: "ws_1",
      createdAtMs: 1000,
      expiresAtMs: 601000,
      rawPrompt: raw,
      rawPromptHash: sha256Tag(normalizeExact(raw)),
      rewrittenPrompt: rewritten,
      rewrittenPromptHash: sha256Tag(normalizeExact(rewritten)),
      rewrittenWithoutExplanations: rewritten,
      fallbackMarkerId: null,
    };

    const res = evaluateGate(req({ rawPrompt: rewritten }), parsePrompt(rewritten), [record], { enabled: true });
    assert.equal(res.action, "pass_through");
    assert.equal(res.reason, "pending_approval_matched");
    assert.equal(res.matchedRecord?.id, "1_abcd");
  });

  it("always translates >15 words even when starting with yes/ok", () => {
    const text = "yes please go ahead and refactor the authentication middleware so expired refresh tokens trigger rotation cleanly";
    const res = evaluateGate(req({ rawPrompt: text }), parsePrompt(text), [], { enabled: true });
    assert.equal(res.action, "translate");
    assert.equal(res.reason, "over_15_words");
  });

  it("passes pure slash commands, <4 words, and closed-vocabulary confirmations, while translating 4-15 word tasks", () => {
    for (const pass of ["/compact", "/arena /plan", "fix typo", "yes looks good", "option 2 please", "好的"]) {
      const res = evaluateGate(req({ rawPrompt: pass }), parsePrompt(pass), [], { enabled: true });
      assert.equal(res.action, "pass_through", `expected pass_through for ${pass}`);
    }

    const task = "ok make the training generalize better";
    const res = evaluateGate(req({ rawPrompt: task }), parsePrompt(task), [], { enabled: true });
    assert.equal(res.action, "translate");
    assert.equal(res.reason, "normal_4_to_15_words");
  });

  it("handles Cursor fallback sentinel and Antigravity Turn-2 fallback approval", () => {
    const cursorWrapper = `${CURSOR_FALLBACK_SENTINEL} [pt-fb:deadbeef]\nRaw request:\nhello world test`;
    const cRes = evaluateGate(
      req({ editor: "cursor", rawPrompt: cursorWrapper }),
      parsePrompt(cursorWrapper),
      [],
      { enabled: true }
    );
    assert.equal(cRes.action, "pass_through");
    assert.equal(cRes.reason, "cursor_fallback_wrapper_sentinel");

    const agRecord = {
      schemaVersion: 1,
      id: "2_fb",
      kind: "antigravity_fallback_awaiting_approval",
      editor: "antigravity",
      convKey: "conv_ag",
      wsKey: null,
      createdAtMs: 1000,
      expiresAtMs: 601000,
      rawPrompt: "make training generalize better",
      rawPromptHash: sha256Tag(normalizeExact("make training generalize better")),
      rewrittenPrompt: "",
      rewrittenPromptHash: "",
      rewrittenWithoutExplanations: "",
      fallbackMarkerId: null,
    };
    const agTurn2 = "yes use that rewrite and also include validation checks across all training scripts right now";
    const agRes = evaluateGate(
      req({ editor: "antigravity", rawPrompt: agTurn2 }),
      parsePrompt(agTurn2),
      [agRecord],
      { enabled: true }
    );
    assert.equal(agRes.action, "pass_through");
    assert.equal(agRes.reason, "antigravity_fallback_approval_turn");
    assert.equal(agRes.matchedRecord?.id, "2_fb");
  });
});
