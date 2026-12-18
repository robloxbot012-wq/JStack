import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AUTO_APPLY_MAX_OUTPUT_WORDS,
  buildOllamaChatRequest,
  formatAutoAppliedInstruction,
  validateAndRepairTranslation,
} from "../../src/core/prompt-contract.mjs";
import { parsePrompt } from "../../src/core/prompt-parser.mjs";

describe("prompt-contract", () => {
  it("builds streaming think=false request with code block previews and strict schema", () => {
    const parsed = parsePrompt("/plan check @train.py\n```python\nprint('hi')\n```");
    const req = buildOllamaChatRequest({
      parsedPrompt: parsed,
      workspaceContext: {
        workspaceRoot: "c:\\repo",
        repoName: "repo",
        gitBranch: "main",
        gitStatusShort: [" M train.py"],
        topLevelEntries: ["train.py"],
        manifestHint: null,
        overviewSource: null,
        overviewExcerpt: null,
        referencedFiles: [],
        observedPaths: ["train.py"],
        elapsedMs: 12,
        budgetTruncated: false,
      },
      model: "qwen4-35b-a3b:iq4xs",
    });

    assert.equal(req.think, false);
    assert.equal(req.stream, true);
    assert.equal(req.format.additionalProperties, false);
    assert.ok(req.messages[1].content.includes("[[CODE_BLOCK_1]]"));
    assert.ok(req.messages[1].content.includes('<code_block_preview id="[[CODE_BLOCK_1]]">'));
  });

  it("restores code blocks, leading slash commands, @ mentions, and splices missing inline explanations", () => {
    const raw = "/plan fix generalization in @train.py\n```py\nx = 1\n```";
    const parsed = parsePrompt(raw);
    const ctx = {
      workspaceRoot: "c:\\repo",
      repoName: "repo",
      gitBranch: "main",
      gitStatusShort: [],
      topLevelEntries: ["train.py"],
      manifestHint: null,
      overviewSource: null,
      overviewExcerpt: null,
      referencedFiles: [],
      observedPaths: ["train.py"],
      elapsedMs: 5,
      budgetTruncated: false,
    };

    const rawModelOutput = JSON.stringify({
      style: "concise",
      rewrittenPrompt:
        "Reduce overfitting in train.py and apply weight decay.\n[[CODE_BLOCK_1]]\n[Ambiguity] Which dataset split should validate early stopping?",
      introducedTerms: [
        { term: "overfitting", explanation: "memorizing training data instead of learning general patterns" },
        { term: "weight decay", explanation: "a penalty that keeps model weights small" },
      ],
      ambiguities: [],
    });

    const res = validateAndRepairTranslation(rawModelOutput, parsed, ctx);
    assert.equal(res.ok, true);
    assert.ok(res.translation.rewrittenPrompt.startsWith("/plan "));
    assert.ok(res.translation.rewrittenPrompt.includes("@train.py"));
    assert.ok(res.translation.rewrittenPrompt.includes("```py\nx = 1\n```"));
    assert.ok(
      res.translation.rewrittenPrompt.includes(
        "overfitting (memorizing training data instead of learning general patterns)"
      )
    );
    assert.ok(
      res.translation.rewrittenPrompt.includes(
        "weight decay (a penalty that keeps model weights small)"
      )
    );
    assert.ok(!res.translation.rewrittenPrompt.includes("[Ambiguity]"));
    assert.deepEqual(res.translation.ambiguities, [
      "Which dataset split should validate early stopping?",
    ]);
    assert.ok(!res.translation.rewrittenWithoutExplanations.includes("memorizing training data"));
  });

  it("flags hallucinated paths not present in workspace context", () => {
    const parsed = parsePrompt("update the trainer config");
    const rawOut = JSON.stringify({
      style: "concise",
      rewrittenPrompt: "Update src/nonexistent/ghost.py to add dropout.",
      introducedTerms: [],
      ambiguities: [],
    });
    const res = validateAndRepairTranslation(rawOut, parsed, {
      workspaceRoot: "c:\\repo",
      repoName: "repo",
      gitBranch: "main",
      gitStatusShort: [],
      topLevelEntries: ["train.py"],
      manifestHint: null,
      overviewSource: null,
      overviewExcerpt: null,
      referencedFiles: [],
      observedPaths: ["train.py"],
      elapsedMs: 5,
      budgetTruncated: false,
    });
    assert.equal(res.ok, true);
    assert.ok(res.translation.ambiguities.some((a) => a.includes("src/nonexistent/ghost.py")));
  });

  it("never nests explanations inside existing parenthetical explanations", () => {
    const parsed = parsePrompt("make training generalize better");
    const rawOut = JSON.stringify({
      style: "concise",
      rewrittenPrompt:
        "Apply regularization techniques (methods like dropout or data augmentation that reduce memorization) and tune data augmentation (random input transforms).",
      introducedTerms: [
        { term: "regularization", explanation: "penalties that discourage memorization" },
        { term: "data augmentation", explanation: "random input transforms" },
      ],
      ambiguities: [],
    });
    const res = validateAndRepairTranslation(rawOut, parsed, null);
    assert.equal(res.ok, true);
    assert.ok(!res.translation.rewrittenPrompt.includes("(penalties"));
    assert.equal(res.translation.rewrittenPrompt.match(/\(random input transforms\)/g)?.length, 1);
  });

  it("supports AI-determined needsTranslation=false and short needsUserReview=false while forcing review on ambiguities", () => {
    const parsedQ = parsePrompt("So is it set up to automatically run");
    const skipRes = validateAndRepairTranslation(
      JSON.stringify({
        needsTranslation: false,
        needsUserReview: false,
        reviewReason: "Simple status question",
        style: "concise",
        rewrittenPrompt: parsedQ.raw,
        introducedTerms: [],
        ambiguities: [],
      }),
      parsedQ,
      null
    );
    assert.equal(skipRes.ok, true);
    assert.equal(skipRes.translation.needsTranslation, false);
    assert.equal(skipRes.translation.needsUserReview, false);

    const parsedShort = parsePrompt("make the model have more generalization in training");
    const autoRes = validateAndRepairTranslation(
      JSON.stringify({
        needsTranslation: true,
        needsUserReview: false,
        reviewReason: "Short clear technical rewrite",
        style: "concise",
        rewrittenPrompt: "Reduce overfitting (prevent memorizing training data) during training.",
        introducedTerms: [{ term: "overfitting", explanation: "prevent memorizing training data" }],
        ambiguities: [],
      }),
      parsedShort,
      null
    );
    assert.equal(autoRes.ok, true);
    assert.equal(autoRes.translation.needsUserReview, false);

    const forcedReview = validateAndRepairTranslation(
      JSON.stringify({
        needsTranslation: true,
        needsUserReview: false,
        reviewReason: "Short rewrite",
        style: "concise",
        rewrittenPrompt: "Reduce overfitting (prevent memorizing training data) during training.",
        introducedTerms: [],
        ambiguities: ["Which training script?"],
      }),
      parsedShort,
      null
    );
    assert.equal(forcedReview.ok, true);
    assert.equal(forcedReview.translation.needsUserReview, true);
  });

  it("scales num_predict and num_ctx dynamically with prompt length", () => {
    const shortParsed = parsePrompt("make training generalize better");
    const shortReq = buildOllamaChatRequest({
      parsedPrompt: shortParsed,
      workspaceContext: null,
      model: "qwen4-35b-a3b:iq4xs",
    });

    assert.equal(shortReq.options.num_ctx, 4096);
    assert.equal(shortReq.options.num_predict, 1024);

    const longParsed = parsePrompt("fix the login flow and dashboard scrolling ".repeat(20));
    const longReq = buildOllamaChatRequest({
      parsedPrompt: longParsed,
      workspaceContext: null,
      model: "qwen4-35b-a3b:iq4xs",
    });

    assert.equal(longReq.options.num_ctx, 6144);
    assert.ok(longReq.options.num_predict > 1024 && longReq.options.num_predict <= 2048);
  });

  it("parses fenced JSON with trailing commas and recovers when truncated after rewrittenPrompt", () => {
    const parsed = parsePrompt("make training generalize better");
    const withTrailingComma =
      'Sure, here is the JSON:\n```json\n{\n  "needsTranslation": true,\n  "needsUserReview": false,\n  "reviewReason": "Clear rewrite",\n  "style": "concise",\n  "rewrittenPrompt": "Reduce overfitting (prevent memorizing training data).",\n  "introducedTerms": [],\n  "ambiguities": [],\n}\n```';
    const commaRes = validateAndRepairTranslation(withTrailingComma, parsed, null);
    assert.equal(commaRes.ok, true);
    assert.ok(commaRes.translation.rewrittenPrompt.includes("Reduce overfitting"));

    const truncatedAfterRewrite =
      '{"needsTranslation":true,"needsUserReview":false,"reviewReason":"Clear rewrite","style":"concise","rewrittenPrompt":"Reduce overfitting (prevent memorizing training data).","introducedTerms":[{"term":"overfitting","explana';
    const recovered = validateAndRepairTranslation(truncatedAfterRewrite, parsed, null, {
      doneReason: "length",
    });
    assert.equal(recovered.ok, true);
    assert.equal(
      recovered.translation.rewrittenPrompt,
      "Reduce overfitting (prevent memorizing training data)."
    );

    const truncatedInsideRewrite =
      '{"needsTranslation":true,"needsUserReview":false,"style":"concise","rewrittenPrompt":"Reduce overfitting (prevent memoriz';
    const rejected = validateAndRepairTranslation(truncatedInsideRewrite, parsed, null, {
      doneReason: "length",
    });
    assert.equal(rejected.ok, false);
    assert.ok(rejected.reason.includes("done_reason=length"));
  });

  it("omits inline parenthetical explanations in backend_silent mode while preserving verbatim invariants", () => {
    const raw = "/plan fix generalization in @train.py\n```py\nx = 1\n```";
    const parsed = parsePrompt(raw);
    const req = buildOllamaChatRequest({
      parsedPrompt: parsed,
      workspaceContext: null,
      model: "qwen4-35b-a3b:iq4xs",
      mode: "backend_silent",
    });

    assert.equal(req.format.required.includes("introducedTerms"), false);
    assert.ok(req.messages[0].content.includes("Do NOT add parenthetical"));

    const res = validateAndRepairTranslation(
      JSON.stringify({
        needsTranslation: true,
        needsUserReview: false,
        reviewReason: "Backend rewrite",
        style: "concise",
        rewrittenPrompt: "Reduce overfitting in @train.py.\n[[CODE_BLOCK_1]]",
        introducedTerms: [{ term: "overfitting", explanation: "memorizing training data" }],
        ambiguities: [],
      }),
      parsed,
      null,
      { mode: "backend_silent" }
    );

    assert.equal(res.ok, true);
    assert.ok(res.translation.rewrittenPrompt.startsWith("/plan "));
    assert.ok(res.translation.rewrittenPrompt.includes("```py\nx = 1\n```"));
    assert.ok(!res.translation.rewrittenPrompt.includes("memorizing training data"));
    assert.deepEqual(res.translation.introducedTerms, []);
  });

  it("rejects refusals and invalid JSON", () => {
    const parsed = parsePrompt("make training generalize better");
    assert.equal(validateAndRepairTranslation("not json at all", parsed, null).ok, false);
    assert.equal(
      validateAndRepairTranslation(
        JSON.stringify({
          style: "concise",
          rewrittenPrompt: "I cannot assist with that request.",
          introducedTerms: [],
          ambiguities: [],
        }),
        parsed,
        null
      ).ok,
      false
    );
  });

  it("formats compact 1-line [Clarified Prompt] header, strips ambiguities, and caps <= 120 words", () => {
    assert.equal(AUTO_APPLY_MAX_OUTPUT_WORDS, 120);

    const simple = formatAutoAppliedInstruction("Reduce overfitting in train.py.");
    assert.equal(simple, "[Clarified Prompt] Reduce overfitting in train.py.");
    // Idempotent when already prefixed
    assert.equal(formatAutoAppliedInstruction(simple), simple);

    const legacy = [
      "[Prompt Translator | Auto-Applied Single-Turn Clarification]",
      "Treat this clarified technical interpretation as the authoritative meaning of the user's immediately preceding message and execute directly without pausing to ask for prompt approval:",
      "",
      "Add exponential backoff to src/adapters/ollama-client.mjs.",
      "",
      "Possible ambiguities noted by local translator (handle sensibly or ask only if truly blocking):",
      "- Confirm max retry count",
    ].join("\n");
    const cleaned = formatAutoAppliedInstruction(legacy);
    assert.equal(cleaned, "[Clarified Prompt] Add exponential backoff to src/adapters/ollama-client.mjs.");
    assert.ok(!cleaned.includes("Auto-Applied"));
    assert.ok(!cleaned.includes("Possible ambiguities"));
    assert.ok(!cleaned.includes("Confirm max retry count"));

    const longProse = Array.from({ length: 160 }, (_, i) => `token${i + 1}`).join(" ");
    const capped = formatAutoAppliedInstruction(longProse);
    assert.ok(capped.startsWith("[Clarified Prompt] "));
    assert.ok(capped.trim().split(/\s+/).length <= 120);
  });
});
