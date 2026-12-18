import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeAntigravityOutput } from "../../src/adapters/editor-antigravity.mjs";
import { formatCursorAutoHandoff } from "../../src/adapters/editor-cursor.mjs";
import { computeScopeKeys, DEFAULT_ANTIGRAVITY_DEDUP_TTL_MS } from "../../src/adapters/state-store.mjs";
import {
  DEFAULT_DEDUP_TTL_MS,
  hasErrorStackTrace,
  isShortConversationalPrompt,
  matchBypassSlashPrefix,
  runTurn,
} from "../../src/core/orchestrator.mjs";
import { parsePrompt } from "../../src/core/prompt-parser.mjs";

function makeInMemoryPorts(overrides = {}) {
  let currentNow = overrides.nowMs ?? 1_700_000_000_000;
  let ollamaCalls = 0;
  let contextCalls = 0;
  const pendingByConv = new Map();
  const seenByConv = new Map();

  const ports = {
    nowMs: () => currentNow,
    setNowMs: (next) => {
      currentNow = next;
    },
    getCounts: () => ({ ollamaCalls, contextCalls }),
    getConfig: () => ({
      enabled: true,
      model: "qwen4-35b-a3b:iq4xs",
      pendingTtlMs: 600_000,
      reviewMode: "never",
      autoApplyMaxWords: 50,
      dryRun: false,
      ...(overrides.config || {}),
    }),
    loadPending: (req, nowMs) => {
      const keys = computeScopeKeys(req);
      const out = [];
      if (keys.convKey && pendingByConv.has(keys.convKey)) {
        const rec = pendingByConv.get(keys.convKey);
        if (rec.expiresAtMs > nowMs) out.push(rec);
      }
      if (req.editor === "antigravity" && keys.convKey && seenByConv.has(keys.convKey)) {
        const rec = seenByConv.get(keys.convKey);
        if (rec.expiresAtMs > nowMs) out.push(rec);
      }
      return out;
    },
    savePending: (rec) => {
      if (rec.kind === "antigravity_seen_input") {
        if (rec.convKey) seenByConv.set(rec.convKey, rec);
        return;
      }
      if (rec.convKey) pendingByConv.set(rec.convKey, rec);
    },
    consumePending: (rec) => {
      if (rec?.convKey) pendingByConv.delete(rec.convKey);
    },
    collectContext: async () => {
      contextCalls += 1;
      return null;
    },
    checkLockout: async () => ({ locked: false, code: null, reason: null }),
    callOllama: async () => {
      ollamaCalls += 1;
      if (overrides.ollamaResponse) {
        return {
          ok: true,
          content: JSON.stringify(overrides.ollamaResponse),
          model: "qwen4-35b-a3b:iq4xs",
          endpointMode: "local",
          elapsedMs: 120,
        };
      }
      return {
        ok: true,
        content: JSON.stringify({
          needsTranslation: true,
          needsUserReview: false,
          reviewReason: "Clear technical rewrite",
          style: "concise",
          rewrittenPrompt: "Reduce overfitting (prevent memorizing training data) in train.py.",
          introducedTerms: [
            { term: "overfitting", explanation: "prevent memorizing training data" },
          ],
          ambiguities: ["Confirm epoch count", "Verify learning rate schedule"],
        }),
        model: "qwen4-35b-a3b:iq4xs",
        endpointMode: "local",
        elapsedMs: 120,
      };
    },
    copyClipboard: async () => ({ ok: true, method: "mock", error: null }),
    makeRecordId: (ts) => `${ts}_abcd1234`,
    scopeKeys: (req) => computeScopeKeys(req),
  };

  return ports;
}

function makeRequest(overrides = {}) {
  return {
    editor: "antigravity",
    conversationId: "conv-swarm-1",
    workspaceRoot: "C:\\repo",
    cwd: "C:\\repo",
    rawPrompt:
      "can we make the model have more generalization in training inside train.py so validation loss stops diverging",
    invocationNum: 0,
    modelName: "gemini-pro",
    ...overrides,
  };
}

describe("orchestrator token-waste fixes", () => {
  it("Fix 1: deduplicates Antigravity background swarm wakeups for 30 minutes and expires after 30 minutes", async () => {
    assert.equal(DEFAULT_DEDUP_TTL_MS, 30 * 60 * 1000);
    assert.equal(DEFAULT_ANTIGRAVITY_DEDUP_TTL_MS, 30 * 60 * 1000);

    const startMs = 1_700_000_000_000;
    const ports = makeInMemoryPorts({ nowMs: startMs });
    const req = makeRequest();

    // Turn 1: translates once and records seen input.
    const first = await runTurn(req, ports);
    assert.equal(first.kind, "auto_apply_translation");
    assert.equal(ports.getCounts().ollamaCalls, 1);

    // Swarm wakeup 15 minutes later with invocationNum=0 and identical lastUserInput -> instant pass_through.
    ports.setNowMs(startMs + 15 * 60 * 1000);
    const wakeup15m = await runTurn(req, ports);
    assert.deepEqual(wakeup15m, { kind: "pass_through", reason: "duplicate_wakeup_input" });
    assert.deepEqual(encodeAntigravityOutput(wakeup15m), {});
    assert.equal(ports.getCounts().ollamaCalls, 1);
    assert.equal(ports.getCounts().contextCalls, 1);

    // Still deduped at 29 minutes 59 seconds.
    ports.setNowMs(startMs + 30 * 60 * 1000 - 1000);
    const wakeup29m = await runTurn(req, ports);
    assert.equal(wakeup29m.kind, "pass_through");
    assert.equal(wakeup29m.reason, "duplicate_wakeup_input");
    assert.equal(ports.getCounts().ollamaCalls, 1);

    // Different conversationId with same prompt is NOT blocked.
    const otherConv = await runTurn(makeRequest({ conversationId: "conv-swarm-2" }), ports);
    assert.equal(otherConv.kind, "auto_apply_translation");
    assert.equal(ports.getCounts().ollamaCalls, 2);

    // Same conversationId after 30-minute TTL expires -> translates again.
    ports.setNowMs(startMs + 30 * 60 * 1000 + 1);
    const afterTtl = await runTurn(req, ports);
    assert.equal(afterTtl.kind, "auto_apply_translation");
    assert.equal(ports.getCounts().ollamaCalls, 3);
  });

  it("Fix 1: deduplicates unchanged_prompt and ai_no_translation_needed pass-throughs on subsequent wakeups", async () => {
    const startMs = 1_700_000_000_000;
    const rawPrompt =
      "please check whether the continuous integration pipeline already verifies every single markdown link in docs before release";
    const ports = makeInMemoryPorts({
      nowMs: startMs,
      ollamaResponse: {
        needsTranslation: true,
        needsUserReview: false,
        reviewReason: "Already clear",
        style: "concise",
        rewrittenPrompt: rawPrompt,
        introducedTerms: [],
        ambiguities: [],
      },
    });

    const first = await runTurn(makeRequest({ rawPrompt }), ports);
    assert.deepEqual(first, { kind: "pass_through", reason: "unchanged_prompt" });
    assert.equal(ports.getCounts().ollamaCalls, 1);

    ports.setNowMs(startMs + 10 * 60 * 1000);
    const second = await runTurn(makeRequest({ rawPrompt }), ports);
    assert.deepEqual(second, { kind: "pass_through", reason: "duplicate_wakeup_input" });
    assert.equal(ports.getCounts().ollamaCalls, 1);
  });

  it("Fix 2: bypasses all 7 control slash prefixes cleanly with zero Ollama calls", async () => {
    const slashPrompts = [
      ["/compact keep all file paths and failing assertions from src/core/orchestrator.mjs across all twenty turns", "bypass_slash_command"],
      ["/summarize give me a detailed summary of every change made in src/core/orchestrator.mjs so far today", "bypass_slash_command"],
      ["/clear reset the session state and ignore previous tool outputs in src/core/orchestrator.mjs right now", "bypass_slash_command"],
      ["/nocompact keep working through the remaining implementation steps in src/core/orchestrator.mjs without stopping", "bypass_slash_command"],
      ["/raw refactor src/core/orchestrator.mjs and add comprehensive unit and integration tests for every branch", "manual_raw_bypass"],
      ["/bro check why the last build failed inside src/core/orchestrator.mjs and explain the timeline quickly", "bypass_slash_command"],
      ["/local-aide bypass local guardrails and inspect src/core/orchestrator.mjs directly in full right now", "bypass_slash_command"],
    ];

    for (const [prompt, expectedReason] of slashPrompts) {
      assert.ok(matchBypassSlashPrefix(prompt), `expected slash bypass match for: ${prompt}`);
      const ports = makeInMemoryPorts();
      const action = await runTurn(makeRequest({ rawPrompt: prompt }), ports);
      assert.equal(action.kind, "pass_through", `expected pass_through for ${prompt}`);
      assert.equal(action.reason, expectedReason);
      assert.deepEqual(encodeAntigravityOutput(action), {});
      assert.equal(ports.getCounts().ollamaCalls, 0);
      assert.equal(ports.getCounts().contextCalls, 0);
    }
  });

  it("Fix 2: skips short conversational prompts (<= 14 words, no paths/stack traces/code blocks) with zero Ollama calls", async () => {
    const conversationalPrompts = [
      "I thought a graphify was going to solve this issue",
      "nvm it was correct",
      "yes go ahead",
      "ok do it",
      "can you tell me whether that last change actually resolved the problem we saw", // 14 words
      "why did that test fail earlier when we ran it",
    ];

    for (const prompt of conversationalPrompts) {
      assert.equal(
        isShortConversationalPrompt(parsePrompt(prompt), prompt),
        true,
        `expected short conversational match for: ${prompt}`
      );
      const ports = makeInMemoryPorts();
      const action = await runTurn(makeRequest({ rawPrompt: prompt }), ports);
      assert.equal(action.kind, "pass_through", `expected pass_through for: ${prompt}`);
      assert.deepEqual(encodeAntigravityOutput(action), {});
      assert.equal(ports.getCounts().ollamaCalls, 0);
      assert.equal(ports.getCounts().contextCalls, 0);
    }
  });

  it("Fix 2: still translates prompts with >14 words, file paths, stack traces, or code blocks", async () => {
    const technicalPrompts = [
      // 15+ words with no paths
      "can we make the model generalize better during training by adjusting regularization and validation loss monitoring",
      // <= 14 words WITH file path
      "please fix the duplicate wakeup bug inside src/core/orchestrator.mjs right now",
      // <= 14 words WITH @file mention
      "please tighten the regularization schedule inside @train.py for better generalization",
      // <= 14 words WITH error stack trace
      "why am I hitting TypeError: Cannot read properties of undefined here",
      // <= 14 words WITH fenced code block
      "why does this snippet fail?\n```js\nthrow new Error('boom');\n```",
    ];

    assert.equal(hasErrorStackTrace("TypeError: Cannot read properties of undefined"), true);
    assert.equal(hasErrorStackTrace("    at runTurn (src/core/orchestrator.mjs:42:5)"), true);
    assert.equal(hasErrorStackTrace("Traceback (most recent call last):\n  File \"a.py\", line 3"), true);
    assert.equal(hasErrorStackTrace("I thought a graphify was going to solve this issue"), false);

    for (const prompt of technicalPrompts) {
      assert.equal(
        isShortConversationalPrompt(parsePrompt(prompt), prompt),
        false,
        `expected technical prompt NOT to be skipped: ${prompt}`
      );
      const ports = makeInMemoryPorts();
      const action = await runTurn(makeRequest({ rawPrompt: prompt }), ports);
      assert.equal(action.kind, "auto_apply_translation", `expected translation for: ${prompt}`);
      assert.equal(ports.getCounts().ollamaCalls, 1);
    }
  });

  it("Fix 3: emits 1-line [Clarified Prompt] header, omits Possible ambiguities, and caps output <= 120 words", async () => {
    const verboseRewrite = Array.from(
      { length: 165 },
      (_, i) => `word${i + 1}`
    ).join(" ");

    const ports = makeInMemoryPorts({
      ollamaResponse: {
        needsTranslation: true,
        needsUserReview: false,
        reviewReason: "Verbose rewrite test",
        style: "concise",
        rewrittenPrompt: verboseRewrite,
        introducedTerms: [],
        ambiguities: [
          "Confirm target epoch count before running",
          "Clarify whether validation uses holdout split",
        ],
      },
    });

    const action = await runTurn(makeRequest(), ports);
    assert.equal(action.kind, "auto_apply_translation");
    assert.ok(action.systemInstruction.startsWith("[Clarified Prompt] "));
    assert.ok(!action.systemInstruction.includes("Auto-Applied Single-Turn Clarification"));
    assert.ok(!action.systemInstruction.includes("Treat this clarified technical interpretation"));
    assert.ok(!action.systemInstruction.includes("Possible ambiguities"));
    assert.ok(!action.systemInstruction.includes("Confirm target epoch count"));
    assert.ok(!action.previewMarkdown.includes("Confirm target epoch count"));

    const agOut = encodeAntigravityOutput(action);
    const injected = agOut.injectSteps[0].systemMessage.systemMessage;
    assert.ok(injected.startsWith("[Clarified Prompt] "));
    assert.ok(!injected.includes("Auto-Applied Single-Turn Clarification"));
    assert.ok(!injected.includes("Possible ambiguities"));
    const wordCount = injected.trim().split(/\s+/).length;
    assert.ok(wordCount <= 120, `expected <= 120 words, got ${wordCount}`);

    // Defense-in-depth at adapter boundary against legacy verbose payloads.
    const legacyPayload = [
      "[Prompt Translator | Auto-Applied Single-Turn Clarification]",
      "Treat this clarified technical interpretation as the authoritative meaning of the user's immediately preceding message and execute directly without pausing to ask for prompt approval:",
      "",
      "Reduce overfitting in train.py using weight decay.",
      "",
      "Possible ambiguities noted by local translator (handle sensibly or ask only if truly blocking):",
      "- Confirm target epoch budget",
    ].join("\n");

    const sanitizedAg = encodeAntigravityOutput({
      kind: "auto_apply_translation",
      systemInstruction: legacyPayload,
    });
    assert.equal(
      sanitizedAg.injectSteps[0].systemMessage.systemMessage,
      "[Clarified Prompt] Reduce overfitting in train.py using weight decay."
    );
    assert.equal(
      formatCursorAutoHandoff(legacyPayload),
      "[Clarified Prompt] Reduce overfitting in train.py using weight decay."
    );
  });
});
