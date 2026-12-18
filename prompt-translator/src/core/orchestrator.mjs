import { buildAntigravityFallback, buildCursorFallbackWrapper, buildFallbackMarkerId } from "./fallback-prompt.mjs";
import { evaluateGate } from "./gate.mjs";
import { parsePrompt } from "./prompt-parser.mjs";
import {
  buildOllamaChatRequest,
  formatAutoAppliedInstruction,
  formatWorkspaceContextSummary,
  validateAndRepairTranslation,
} from "./prompt-contract.mjs";
import { renderAutoApplyPreview, renderCursorFallbackMessage, renderPausePreview } from "./renderer.mjs";
import { normalizeExact } from "./similarity.mjs";
import { buildTelemetryEvent } from "./telemetry.mjs";
import {
  CONTEXT_INJECTING_EDITORS,
  DEFAULT_MIN_RETRY_BUDGET_MS,
  DEFAULT_OLLAMA_TIMEOUT_MS,
  SCHEMA_VERSION,
  sha256Tag,
} from "./types.mjs";

export const DEFAULT_DEDUP_TTL_MS = 30 * 60 * 1000;
export const SHORT_CONVERSATIONAL_MAX_WORDS = 14;

const BYPASS_SLASH_PREFIX_RE =
  /^\s*(\/(?:compact|summarize|clear|nocompact|raw|bro|local-aide))(?=$|[\s,:;!?])/i;

const EXTRA_FILE_PATH_RE =
  /(?:^|[\s(\["'`])[A-Za-z0-9_.-]+\.(?:mdc|vue|svelte|rb|php|kt|kts|swift|bat|psm1|proto|graphql|prisma|tf|tfvars|ipynb|csproj|sln|cmake)(?::\d+(?:-\d+)?)?(?=$|[\s,.;:!?)\]`"'])/i;

const STACK_TRACE_PATTERNS = [
  /^\s*at\s+(?:[^\r\n(]+\s+\()?[^\s)]+:\d+(?::\d+)?\)?/m,
  /\bin\s+\S+:line\s+\d+/i,
  /Traceback\s*\(most recent call last\)/i,
  /^\s*File\s+"[^"]+",\s*line\s+\d+/m,
  /\b(?:[A-Z][A-Za-z0-9]*(?:Error|Exception|Fault)|Error|UnhandledPromiseRejection)\s*:/,
  /\b(?:ENOENT|EACCES|EPERM|EBUSY|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EADDRINUSE|ENOTFOUND|ERR_[A-Z0-9_]+)\b/,
  /^\s*panic:\s+/m,
  /\bthread\s+'[^']+'\s+panicked\s+at\b/,
  /\berror(?:\[[A-Z]\d+\]|\s+(?:TS|CS|E)\d+)\s*:/i,
];

/**
 * Match bypass slash commands that must always pass through untouched.
 * @param {string} rawPrompt
 * @returns {string | null}
 */
export function matchBypassSlashPrefix(rawPrompt) {
  const m = String(rawPrompt ?? "").match(BYPASS_SLASH_PREFIX_RE);
  return m ? m[1].toLowerCase() : null;
}

/**
 * Detect error stack traces, tracebacks, runtime exceptions, or compiler error headers.
 * @param {string} rawPrompt
 * @returns {boolean}
 */
export function hasErrorStackTrace(rawPrompt) {
  const text = String(rawPrompt ?? "");
  return STACK_TRACE_PATTERNS.some((re) => re.test(text));
}

/**
 * Detect short, clear, conversational prompts (<= 14 words with no file paths,
 * no error stack traces, and no code blocks) that should pass through with zero
 * Ollama call and zero systemMessage injection.
 * @param {import("./types.mjs").ParsedPrompt} parsed
 * @param {string} rawPrompt
 * @returns {boolean}
 */
export function isShortConversationalPrompt(parsed, rawPrompt) {
  if (!parsed || !parsed.trimmed) return false;
  if (parsed.naturalWordCount > SHORT_CONVERSATIONAL_MAX_WORDS) return false;
  if (parsed.filePaths.length > 0 || parsed.atFileMentions.length > 0) return false;
  if (parsed.fencedCodeBlocks.length > 0 || /```|~~~/.test(String(rawPrompt ?? ""))) return false;
  if (EXTRA_FILE_PATH_RE.test(String(rawPrompt ?? ""))) return false;
  if (hasErrorStackTrace(rawPrompt)) return false;
  return true;
}

/**
 * Pure turn orchestrator wiring gating, workspace grounding, lockout checks,
 * local qwen4 translation, clipboard copy, pending persistence, and fallback.
 *
 * @param {import("./types.mjs").HookRequest} request
 * @param {{
 *   nowMs: () => number,
 *   getConfig: () => { enabled: boolean, model: string, pendingTtlMs: number, dryRun?: boolean },
 *   loadPending: (request: import("./types.mjs").HookRequest, nowMs: number) => import("./types.mjs").PendingRecord[],
 *   savePending: (record: import("./types.mjs").PendingRecord) => void,
 *   consumePending: (record: import("./types.mjs").PendingRecord) => void,
 *   collectContext: (request: import("./types.mjs").HookRequest, parsed: import("./types.mjs").ParsedPrompt) => Promise<import("./types.mjs").WorkspaceContext | null>,
 *   checkLockout: () => Promise<{ locked: boolean, code: string | null, reason: string | null }>,
 *   callOllama: (payload: object) => Promise<{ ok: true, content: string, model: string, endpointMode: string, elapsedMs: number } | { ok: false, code: string, reason: string }>,
 *   copyClipboard: (text: string) => Promise<import("./types.mjs").ClipboardResult>,
 *   makeRecordId: (nowMs: number) => string,
 *   scopeKeys: (request: import("./types.mjs").HookRequest) => { convKey: string | null, wsKey: string | null }
 * }} ports
 * @returns {Promise<import("./types.mjs").HookAction>}
 */
export async function runTurn(request, ports) {
  const nowMs = ports.nowMs();
  const config = ports.getConfig();
  const parsed = parsePrompt(request.rawPrompt);
  const translationMode =
    config.reviewMode === "never" && !request.previewExplanations
      ? "backend_silent"
      : "review_preview";

  const emitMetric = (outcome, extra = {}) => {
    if (typeof ports.recordMetric !== "function") return;
    try {
      ports.recordMetric(
        buildTelemetryEvent(
          {
            editor: request.editor,
            outcome,
            model: extra.model ?? config.model ?? null,
            promptLen: request.rawPrompt ? request.rawPrompt.length : 0,
            mode: translationMode,
            ...extra,
          },
          new Date(ports.nowMs()).toISOString()
        )
      );
    } catch {
      // Fail-open: telemetry must never break a turn.
    }
  };

  if (request.editor === "antigravity" && request.invocationNum !== 0) {
    return { kind: "pass_through", reason: "non_zero_invocation" };
  }
  if (config.enabled === false) {
    return { kind: "pass_through", reason: "disabled" };
  }
  if (!parsed.trimmed) {
    return { kind: "pass_through", reason: "empty_prompt" };
  }

  const dedupTtlMs =
    Number(config.dedupTtlMs) > 0 ? Number(config.dedupTtlMs) : DEFAULT_DEDUP_TTL_MS;
  const rawPromptHash = sha256Tag(normalizeExact(request.rawPrompt));
  const trimmedPromptHash = sha256Tag(parsed.trimmed);

  const recordAntigravitySeen = () => {
    if (request.editor !== "antigravity" || config.dryRun) return;
    const keys =
      typeof ports.scopeKeys === "function"
        ? ports.scopeKeys(request)
        : { convKey: null, wsKey: null };
    if (!keys?.convKey) return;
    if (typeof ports.recordRecentInput === "function") {
      ports.recordRecentInput(keys.convKey, rawPromptHash, nowMs, dedupTtlMs);
      return;
    }
    if (typeof ports.savePending === "function") {
      ports.savePending({
        schemaVersion: SCHEMA_VERSION,
        id:
          typeof ports.makeRecordId === "function"
            ? ports.makeRecordId(nowMs)
            : `seen_${nowMs}`,
        kind: "antigravity_seen_input",
        editor: "antigravity",
        convKey: keys.convKey,
        wsKey: null,
        createdAtMs: nowMs,
        expiresAtMs: nowMs + dedupTtlMs,
        rawPrompt: "",
        rawPromptHash,
        rewrittenPrompt: "",
        rewrittenPromptHash: "",
        rewrittenWithoutExplanations: "",
        fallbackMarkerId: null,
      });
    }
  };

  // Bypass explicit control/mode slash commands immediately (zero Ollama call, zero injection).
  const bypassSlash = matchBypassSlashPrefix(request.rawPrompt);
  if (bypassSlash) {
    recordAntigravitySeen();
    return {
      kind: "pass_through",
      reason: bypassSlash === "/raw" ? "manual_raw_bypass" : "bypass_slash_command",
    };
  }

  const pendingCandidates =
    request.editor === "cli" ? [] : ports.loadPending(request, nowMs);

  // Antigravity wakeup deduplication: invocationNum resets to 0 on background swarm
  // wakeups while lastUserInput still holds the prior human prompt.
  if (request.editor === "antigravity" && !request.forceTranslate) {
    const keys =
      typeof ports.scopeKeys === "function"
        ? ports.scopeKeys(request)
        : { convKey: null, wsKey: null };
    if (
      keys?.convKey &&
      typeof ports.hasRecentInput === "function" &&
      (ports.hasRecentInput(keys.convKey, rawPromptHash, nowMs, dedupTtlMs) ||
        ports.hasRecentInput(keys.convKey, trimmedPromptHash, nowMs, dedupTtlMs))
    ) {
      return { kind: "pass_through", reason: "duplicate_wakeup_input" };
    }
    const seenMatch = pendingCandidates.find(
      (rec) =>
        rec &&
        rec.kind === "antigravity_seen_input" &&
        Number(rec.expiresAtMs || 0) > nowMs &&
        (rec.rawPromptHash === rawPromptHash || rec.rawPromptHash === trimmedPromptHash)
    );
    if (seenMatch) {
      return { kind: "pass_through", reason: "duplicate_wakeup_input" };
    }
  }

  const decision = evaluateGate(request, parsed, pendingCandidates, config);
  if (decision.action === "pass_through") {
    if (decision.matchedRecord && !config.dryRun) {
      ports.consumePending(decision.matchedRecord);
    }
    recordAntigravitySeen();
    return { kind: "pass_through", reason: decision.reason };
  }

  // Skip short, clear, conversational prompts (<= 14 words, no paths/stack traces/code blocks).
  if (!request.forceTranslate && isShortConversationalPrompt(parsed, request.rawPrompt)) {
    recordAntigravitySeen();
    return { kind: "pass_through", reason: "short_conversational" };
  }

  // Collect bounded read-only workspace context BEFORE lockout check so
  // zero-key active-model fallbacks remain grounded in repo structure.
  const workspaceContext = await ports.collectContext(request, parsed);

  const buildFallbackAction = async (unavailableCode, unavailableReason) => {
    const workspaceSummary = formatWorkspaceContextSummary(workspaceContext);

    if (CONTEXT_INJECTING_EDITORS.has(request.editor)) {
      const fb = buildAntigravityFallback({
        rawPrompt: request.rawPrompt,
        unavailableReason,
        workspaceContext,
        reviewMode: config.reviewMode,
      });
      if (!config.dryRun && config.reviewMode !== "never") {
        const keys = ports.scopeKeys(request);
        if (keys.convKey) {
          ports.savePending({
            schemaVersion: SCHEMA_VERSION,
            id: ports.makeRecordId(nowMs),
            kind: "antigravity_fallback_awaiting_approval",
            editor: request.editor,
            convKey: keys.convKey,
            wsKey: null,
            createdAtMs: nowMs,
            expiresAtMs: nowMs + config.pendingTtlMs,
            rawPrompt: request.rawPrompt,
            rawPromptHash: sha256Tag(normalizeExact(request.rawPrompt)),
            rewrittenPrompt: "",
            rewrittenPromptHash: "",
            rewrittenWithoutExplanations: "",
            fallbackMarkerId: null,
          });
        }
      }
      recordAntigravitySeen();
      return {
        kind: "fallback_active_model",
        unavailableCode,
        unavailableReason,
        workspaceSummary,
        systemInstruction: fb.systemInstruction,
        userMarkdown: fb.userMarkdown,
        plainText: fb.plainText,
        clipboard: null,
        wrapperText: null,
      };
    }

    if (request.editor === "cursor") {
      if (config.reviewMode === "never") {
        const fbDirect = buildAntigravityFallback({
          rawPrompt: request.rawPrompt,
          unavailableReason,
          workspaceContext,
          reviewMode: "never",
        });
        if (!config.dryRun) {
          const keys = ports.scopeKeys(request);
          ports.savePending({
            schemaVersion: SCHEMA_VERSION,
            id: ports.makeRecordId(nowMs),
            kind: "cursor_auto_handoff",
            editor: "cursor",
            convKey: keys.convKey,
            wsKey: keys.wsKey,
            createdAtMs: nowMs,
            expiresAtMs: nowMs + 120_000,
            rawPrompt: request.rawPrompt,
            rawPromptHash: sha256Tag(normalizeExact(request.rawPrompt)),
            rewrittenPrompt: fbDirect.systemInstruction,
            rewrittenPromptHash: sha256Tag(unavailableReason),
            rewrittenWithoutExplanations: "",
            fallbackMarkerId: null,
          });
        }
        return { kind: "pass_through", reason: `fallback_auto_passthrough:${unavailableCode}` };
      }

      const markerId = buildFallbackMarkerId(request.rawPrompt, nowMs);
      const { wrapperText } = buildCursorFallbackWrapper({
        rawPrompt: request.rawPrompt,
        unavailableReason,
        workspaceContext,
        markerId,
      });
      const clipboard = config.dryRun
        ? { ok: false, method: "dry_run", error: "dry run skipped clipboard" }
        : await ports.copyClipboard(wrapperText);
      if (!config.dryRun) {
        const keys = ports.scopeKeys(request);
        ports.savePending({
          schemaVersion: SCHEMA_VERSION,
          id: ports.makeRecordId(nowMs),
          kind: "cursor_fallback_wrapper",
          editor: "cursor",
          convKey: keys.convKey,
          wsKey: keys.wsKey,
          createdAtMs: nowMs,
          expiresAtMs: nowMs + config.pendingTtlMs,
          rawPrompt: request.rawPrompt,
          rawPromptHash: sha256Tag(normalizeExact(request.rawPrompt)),
          rewrittenPrompt: wrapperText,
          rewrittenPromptHash: sha256Tag(normalizeExact(wrapperText)),
          rewrittenWithoutExplanations: wrapperText,
          fallbackMarkerId: markerId,
        });
      }
      const userMessage = renderCursorFallbackMessage({
        unavailableReason,
        wrapperText,
        clipboard,
      });
      return {
        kind: "fallback_active_model",
        unavailableCode,
        unavailableReason,
        workspaceSummary,
        systemInstruction: null,
        userMarkdown: userMessage,
        plainText: userMessage,
        clipboard,
        wrapperText,
      };
    }

    const fb = buildAntigravityFallback({
      rawPrompt: request.rawPrompt,
      unavailableReason,
      workspaceContext,
    });
    return {
      kind: "fallback_active_model",
      unavailableCode,
      unavailableReason,
      workspaceSummary,
      systemInstruction: fb.systemInstruction,
      userMarkdown: fb.userMarkdown,
      plainText: fb.plainText,
      clipboard: null,
      wrapperText: null,
    };
  };

  const lockout = await ports.checkLockout();
  if (lockout.locked) {
    const code = lockout.code || "locked_out";
    emitMetric("fallback", { code, elapsedMs: Math.max(0, ports.nowMs() - nowMs) });
    return buildFallbackAction(code, lockout.reason || "Local qwen4 is locked out");
  }

  const reqBody = buildOllamaChatRequest({
    parsedPrompt: parsed,
    workspaceContext,
    model: config.model,
    mode: translationMode,
  });

  const startMs = ports.nowMs();
  const hardTimeoutMs = Number(config.ollamaTimeoutMs) > 0 ? Number(config.ollamaTimeoutMs) : DEFAULT_OLLAMA_TIMEOUT_MS;
  const deadlineMs = startMs + hardTimeoutMs;
  const minRetryBudgetMs =
    Number(config.minRetryBudgetMs) >= 500 ? Number(config.minRetryBudgetMs) : DEFAULT_MIN_RETRY_BUDGET_MS;

  let backend = await ports.callOllama(reqBody, { deadlineMs });
  let retried = Boolean(backend?.retried);
  if (!backend.ok) {
    emitMetric("fallback", {
      code: backend.code,
      endpointMode: backend.endpointMode || null,
      host: backend.host || null,
      elapsedMs: backend.elapsedMs || Math.max(1, ports.nowMs() - startMs),
      circuitState: backend.circuitState || null,
      retried,
    });
    return buildFallbackAction(backend.code, backend.reason);
  }

  let validated = validateAndRepairTranslation(
    backend.content,
    parsed,
    workspaceContext,
    {
      autoApplyMaxWords: config.autoApplyMaxWords,
      doneReason: backend.doneReason || null,
      mode: translationMode,
    }
  );

  // Single bounded semantic retry on invalid_output when time budget allows and no prior retry occurred.
  if (!validated.ok && validated.code === "invalid_output" && !retried) {
    const remainingBudgetMs = deadlineMs - ports.nowMs();
    if (remainingBudgetMs >= minRetryBudgetMs) {
      retried = true;
      const prevPredict = reqBody.options?.num_predict || 1024;
      const bumpedPredict =
        backend.doneReason === "length" ? Math.min(2560, prevPredict + 512) : prevPredict;
      const retryBody = buildOllamaChatRequest({
        parsedPrompt: parsed,
        workspaceContext,
        model: config.model,
        mode: translationMode,
        schemaFormat: "json",
        numPredict: bumpedPredict,
      });
      const retryRes = await ports.callOllama(retryBody, {
        deadlineMs,
        excludeHosts: backend.host ? [backend.host] : [],
      });
      if (retryRes.ok) {
        backend = {
          ...retryRes,
          elapsedMs: Math.max(1, ports.nowMs() - startMs),
          retried: true,
        };
        validated = validateAndRepairTranslation(
          backend.content,
          parsed,
          workspaceContext,
          {
            autoApplyMaxWords: config.autoApplyMaxWords,
            doneReason: backend.doneReason || null,
            mode: translationMode,
          }
        );
      }
    }
  }

  if (!validated.ok) {
    emitMetric("fallback", {
      code: validated.code,
      endpointMode: backend.endpointMode || null,
      host: backend.host || null,
      model: backend.model || config.model,
      elapsedMs: backend.elapsedMs || Math.max(1, ports.nowMs() - startMs),
      doneReason: backend.doneReason || null,
      circuitState: backend.circuitState || null,
      retried,
    });
    return buildFallbackAction(validated.code, validated.reason);
  }

  const { translation } = validated;
  if (!translation.needsTranslation) {
    recordAntigravitySeen();
    emitMetric("pass_through", {
      code: "ai_no_translation_needed",
      endpointMode: backend.endpointMode || null,
      host: backend.host || null,
      model: backend.model || config.model,
      elapsedMs: backend.elapsedMs || Math.max(1, ports.nowMs() - startMs),
      doneReason: backend.doneReason || null,
      circuitState: backend.circuitState || null,
      retried,
    });
    return { kind: "pass_through", reason: "ai_no_translation_needed" };
  }
  if (translation.unchanged) {
    recordAntigravitySeen();
    emitMetric("pass_through", {
      code: "unchanged_prompt",
      endpointMode: backend.endpointMode || null,
      host: backend.host || null,
      model: backend.model || config.model,
      elapsedMs: backend.elapsedMs || Math.max(1, ports.nowMs() - startMs),
      doneReason: backend.doneReason || null,
      circuitState: backend.circuitState || null,
      retried,
    });
    return { kind: "pass_through", reason: "unchanged_prompt" };
  }

  const latencyMs = backend.elapsedMs || Math.max(1, ports.nowMs() - startMs);

  const shouldAutoApply =
    config.reviewMode === "never" ||
    (config.reviewMode === "auto" && translation.needsUserReview === false);

  if (shouldAutoApply) {
    const compactSystemInstruction = formatAutoAppliedInstruction(translation.rewrittenPrompt);
    const autoRendered = renderAutoApplyPreview({
      translation: { ...translation, ambiguities: [] },
      model: backend.model || config.model,
      latencyMs,
    });
    if (request.editor === "cursor" && !config.dryRun) {
      const keys = ports.scopeKeys(request);
      ports.savePending({
        schemaVersion: SCHEMA_VERSION,
        id: ports.makeRecordId(nowMs),
        kind: "cursor_auto_handoff",
        editor: "cursor",
        convKey: keys.convKey,
        wsKey: keys.wsKey,
        createdAtMs: nowMs,
        expiresAtMs: nowMs + 120_000,
        rawPrompt: request.rawPrompt,
        rawPromptHash: sha256Tag(normalizeExact(request.rawPrompt)),
        rewrittenPrompt: compactSystemInstruction,
        rewrittenPromptHash: sha256Tag(normalizeExact(translation.rewrittenPrompt)),
        rewrittenWithoutExplanations: translation.rewrittenWithoutExplanations,
        fallbackMarkerId: null,
      });
    }
    recordAntigravitySeen();
    emitMetric("auto_apply", {
      code: "ok",
      endpointMode: backend.endpointMode || "local",
      host: backend.host || null,
      model: backend.model || config.model,
      elapsedMs: latencyMs,
      outputLen: translation.rewrittenPrompt.length,
      doneReason: backend.doneReason || null,
      circuitState: backend.circuitState || null,
      retried,
    });
    return {
      kind: "auto_apply_translation",
      translation,
      systemInstruction: compactSystemInstruction,
      previewMarkdown: autoRendered.markdown,
      previewPlainText: autoRendered.plainText,
      model: backend.model || config.model,
      endpointMode: backend.endpointMode || "local",
      host: backend.host || null,
      doneReason: backend.doneReason || null,
      circuitState: backend.circuitState || null,
      retried,
      translationMode,
      latencyMs,
    };
  }

  const clipboard = config.dryRun
    ? { ok: false, method: "dry_run", error: "dry run skipped clipboard" }
    : await ports.copyClipboard(translation.rewrittenPrompt);

  if (!config.dryRun && request.editor !== "cli") {
    const keys = ports.scopeKeys(request);
    ports.savePending({
      schemaVersion: SCHEMA_VERSION,
      id: ports.makeRecordId(nowMs),
      kind: "translation",
      editor: request.editor,
      convKey: keys.convKey,
      wsKey: keys.wsKey,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + config.pendingTtlMs,
      rawPrompt: request.rawPrompt,
      rawPromptHash: sha256Tag(normalizeExact(request.rawPrompt)),
      rewrittenPrompt: translation.rewrittenPrompt,
      rewrittenPromptHash: sha256Tag(normalizeExact(translation.rewrittenPrompt)),
      rewrittenWithoutExplanations: translation.rewrittenWithoutExplanations,
      fallbackMarkerId: null,
    });
  }

  const rendered = renderPausePreview({
    translation,
    clipboard,
    model: backend.model || config.model,
    latencyMs,
  });

  emitMetric("pause_preview", {
    code: "ok",
    endpointMode: backend.endpointMode || "local",
    host: backend.host || null,
    model: backend.model || config.model,
    elapsedMs: latencyMs,
    outputLen: translation.rewrittenPrompt.length,
    doneReason: backend.doneReason || null,
    circuitState: backend.circuitState || null,
    retried,
  });

  return {
    kind: "pause_with_preview",
    translation,
    clipboard,
    previewMarkdown: rendered.markdown,
    previewPlainText: rendered.plainText,
    model: backend.model || config.model,
    endpointMode: backend.endpointMode || "local",
    host: backend.host || null,
    doneReason: backend.doneReason || null,
    circuitState: backend.circuitState || null,
    retried,
    translationMode,
    latencyMs,
  };
}
