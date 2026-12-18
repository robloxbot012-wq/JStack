import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildAntigravityFallback,
  buildCursorFallbackWrapper,
  buildFallbackMarkerId,
} from "../../src/core/fallback-prompt.mjs";
import {
  computeAdaptiveFence,
  renderCursorFallbackMessage,
  renderPausePreview,
} from "../../src/core/renderer.mjs";
import { CURSOR_FALLBACK_SENTINEL } from "../../src/core/types.mjs";

describe("renderer and fallback-prompt", () => {
  it("sizes adaptive fences above inner code blocks and separates ambiguities", () => {
    const rewritten = "Run this check:\n```bash\necho ok\n```";
    assert.equal(computeAdaptiveFence(rewritten), "````");

    const rendered = renderPausePreview({
      translation: {
        style: "concise",
        rewrittenPrompt: rewritten,
        rewrittenWithoutExplanations: rewritten,
        introducedTerms: [],
        ambiguities: ["Confirm target branch"],
        repairNotes: [],
        unchanged: false,
      },
      clipboard: { ok: true, method: "clip.exe", error: null },
      model: "qwen4-35b-a3b:iq4xs",
      latencyMs: 1400,
    });

    assert.ok(rendered.markdown.includes("````text"));
    assert.ok(rendered.markdown.indexOf("Confirm target branch") > rendered.markdown.lastIndexOf("````"));
  });

  it("renders full copyable block and warning when clipboard copy fails", () => {
    const rendered = renderPausePreview({
      translation: {
        style: "concise",
        rewrittenPrompt: "Reduce overfitting (prevent memorizing training data).",
        rewrittenWithoutExplanations: "Reduce overfitting.",
        introducedTerms: [],
        ambiguities: [],
        repairNotes: [],
        unchanged: false,
      },
      clipboard: { ok: false, method: "none", error: "clipboard locked" },
      model: "qwen4-35b-a3b:iq4xs",
      latencyMs: 900,
    });

    assert.ok(rendered.markdown.includes("Auto-copy to clipboard failed (clipboard locked)"));
    assert.ok(rendered.markdown.includes("Reduce overfitting (prevent memorizing training data)."));
  });

  it("builds direct-execution fallback by default and single-turn pause fallback when reviewMode=always", () => {
    const agDirect = buildAntigravityFallback({
      rawPrompt: "make training generalize better",
      unavailableReason: "LoRA training active",
      workspaceContext: null,
    });
    assert.ok(agDirect.systemInstruction.includes("Single-Turn Direct Execution"));
    assert.ok(agDirect.systemInstruction.includes("Do NOT translate the prompt"));
    assert.ok(agDirect.systemInstruction.includes("[Translation unavailable (LoRA training active) | Executing original prompt directly]"));
    assert.ok(agDirect.userMarkdown.includes("Translation unavailable"));

    const agAlways = buildAntigravityFallback({
      rawPrompt: "make training generalize better",
      unavailableReason: "LoRA training active",
      workspaceContext: null,
      reviewMode: "always",
    });
    assert.ok(agAlways.systemInstruction.includes("Single-Turn Scope"));
    assert.ok(agAlways.systemInstruction.includes("Do NOT call any tools"));
    assert.ok(agAlways.userMarkdown.includes("LoRA training active"));

    const markerId = buildFallbackMarkerId("make training generalize better", 12345);
    assert.match(markerId, /^[a-f0-9]{8}$/);

    const { wrapperText } = buildCursorFallbackWrapper({
      rawPrompt: "make training generalize better",
      unavailableReason: "quiet hours active",
      workspaceContext: null,
      markerId,
    });
    assert.ok(wrapperText.startsWith(`${CURSOR_FALLBACK_SENTINEL} [pt-fb:${markerId}]`));

    const msgFail = renderCursorFallbackMessage({
      unavailableReason: "quiet hours active",
      wrapperText,
      clipboard: { ok: false, method: "none", error: "boom" },
    });
    assert.ok(msgFail.includes(wrapperText));
  });
});
