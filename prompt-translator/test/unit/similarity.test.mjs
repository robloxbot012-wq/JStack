import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { matchPendingApproval, normalizeExact } from "../../src/core/similarity.mjs";
import { sha256Tag } from "../../src/core/types.mjs";

function makeRecord(rawPrompt, rewrittenPrompt, rewrittenWithoutExplanations = rewrittenPrompt) {
  return {
    schemaVersion: 1,
    id: "1734331200000_abcd1234",
    kind: "translation",
    editor: "cursor",
    convKey: "conv_test",
    wsKey: "ws_test",
    createdAtMs: 1000,
    expiresAtMs: 601000,
    rawPrompt,
    rawPromptHash: sha256Tag(normalizeExact(rawPrompt)),
    rewrittenPrompt,
    rewrittenPromptHash: sha256Tag(normalizeExact(rewrittenPrompt)),
    rewrittenWithoutExplanations,
    fallbackMarkerId: null,
  };
}

describe("similarity", () => {
  const raw = "can we make the model have more generalization in training";
  const rewritten =
    "Reduce overfitting (prevent the model from memorizing training data so it handles new inputs better) by adding weight decay (a penalty that keeps model weights small) and dropout in @train.py.";
  const stripped =
    "Reduce overfitting by adding weight decay and dropout in @train.py.";

  it("matches exact paste across CRLF/whitespace differences", () => {
    const rec = makeRecord(raw, rewritten, stripped);
    const res = matchPendingApproval(rewritten.replace(/ /g, "  ").replace(/\n/g, "\r\n"), rec);
    assert.equal(res.matched, true);
    assert.equal(res.mode, "exact_hash");
  });

  it("matches paste when user strips inline explanations", () => {
    const rec = makeRecord(raw, rewritten, stripped);
    const res = matchPendingApproval(stripped, rec);
    assert.equal(res.matched, true);
    assert.equal(res.mode, "explanations_stripped_exact");
  });

  it("matches paste with light edits or appended clarification", () => {
    const rec = makeRecord(raw, rewritten, stripped);
    const edited = `${stripped} Also log validation loss every 100 steps.`;
    const res = matchPendingApproval(edited, rec);
    assert.equal(res.matched, true);
  });

  it("rejects exact resubmission of original raw prompt and 1-word raw edit", () => {
    const rec = makeRecord(raw, rewritten, stripped);
    const exactRaw = matchPendingApproval(raw, rec);
    assert.equal(exactRaw.matched, false);
    assert.equal(exactRaw.reason, "identical_to_raw_prompt");

    const minorRawEdit = matchPendingApproval(
      "can we make the model have more generalization in training please",
      rec
    );
    assert.equal(minorRawEdit.matched, false);
  });

  it("rejects unrelated new prompt", () => {
    const rec = makeRecord(raw, rewritten, stripped);
    const unrelated = matchPendingApproval(
      "update the sidebar CSS color palette and fix mobile navigation bar wrapping",
      rec
    );
    assert.equal(unrelated.matched, false);
  });
});
