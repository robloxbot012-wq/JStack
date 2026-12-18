import { runTurn } from "../core/orchestrator.mjs";
import { redactSecrets } from "../core/redactor.mjs";
import { createCircuitStore } from "../adapters/circuit-store.mjs";
import { copyToClipboard } from "../adapters/clipboard-win.mjs";
import { appendErrorLog, loadRuntimeConfig } from "../adapters/config.mjs";
import { encodeAntigravityOutput, parseAntigravityInput } from "../adapters/editor-antigravity.mjs";
import { checkLockout } from "../adapters/lockout.mjs";
import { callOllamaChat } from "../adapters/ollama-client.mjs";
import { computeScopeKeys, createPendingStore } from "../adapters/state-store.mjs";
import { appendTelemetryEvent } from "../adapters/telemetry-store.mjs";
import { collectWorkspaceContext } from "../adapters/workspace-context.mjs";
import { sha256Tag } from "../core/types.mjs";
import { normalizeExact } from "../core/similarity.mjs";

if (process.argv.includes("--health-check")) {
  process.stdout.write("{}\n");
  process.exit(0);
}

let rawStdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  rawStdin += chunk;
});

process.stdin.on("end", async () => {
  let homeDir = null;
  try {
    const config = loadRuntimeConfig();
    homeDir = config.homeDir;
    const request = parseAntigravityInput(rawStdin);
    const store = createPendingStore(config.homeDir);

    // Dedup guard: skip duplicate background-wakeup re-translations
    const keys = computeScopeKeys(request);
    const rawHash = sha256Tag(normalizeExact(request.rawPrompt));
    if (request.invocationNum === 0 && request.rawPrompt.trim() && keys.convKey && store.hasRecentAntigravityInput(keys.convKey, rawHash, Date.now())) {
      process.stdout.write("{}\n");
      process.exit(0);
    }

    const circuitStore = config.circuitBreakerEnabled
      ? createCircuitStore(config.homeDir, {
          failureThreshold: config.cbFailureThreshold,
          cooldownMs: config.cbCooldownMs,
          probeLeaseMs: config.cbProbeLeaseMs,
        })
      : null;

    const action = await runTurn(request, {
      nowMs: () => Date.now(),
      getConfig: () => config,
      loadPending: (req, nowMs) => store.loadPending(req, nowMs),
      savePending: (rec) => store.savePending(rec),
      consumePending: (rec) => store.consumePending(rec),
      collectContext: (req, parsed) =>
        collectWorkspaceContext(req, parsed, {
          budgetMs: config.contextBudgetMs,
          maxChars: config.contextMaxChars,
        }),
      checkLockout: () => checkLockout(config),
      callOllama: (body, callOpts) =>
        callOllamaChat(config, body, { ...callOpts, circuitStore }),
      recordMetric: (ev) => {
        if (config.telemetryEnabled) {
          appendTelemetryEvent(config.homeDir, ev, { maxBytes: config.metricsMaxBytes });
        }
      },
      copyClipboard: (text) =>
        config.clipboardEnabled
          ? copyToClipboard(text)
          : Promise.resolve({ ok: false, method: "disabled", error: "clipboard disabled" }),
      makeRecordId: (nowMs) => store.makeRecordId(nowMs),
      scopeKeys: (req) => computeScopeKeys(req),
    });

    // Log non-crash local AI failures
    if (action.kind === "fallback_active_model") {
      appendErrorLog(config.homeDir, {
        hook: "antigravity",
        code: action.unavailableCode,
        reason: action.unavailableReason,
        model: config.model,
        promptLen: request.rawPrompt.length,
      });
    }

    // Record successful/fallback inputs to prevent duplicate re-translations
    if (keys.convKey && (action.kind === "auto_apply_translation" || action.kind === "fallback_active_model" || (action.kind === "pass_through" && action.reason === "ai_no_translation_needed"))) {
      store.recordAntigravityInput(keys.convKey, rawHash, Date.now());
    }

    const out = encodeAntigravityOutput(action, {
      pauseStepType: config.antigravityPauseStepType,
    });
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch (err) {
    if (homeDir) {
      appendErrorLog(homeDir, {
        hook: "antigravity",
        error: redactSecrets(err?.stack || err?.message || String(err)),
      });
      if (process.env.PROMPT_TRANSLATOR_DISABLE_TELEMETRY !== "1") {
        appendTelemetryEvent(homeDir, {
          editor: "antigravity",
          outcome: "error",
          code: "hook_exception",
        });
      }
    }
    process.stdout.write("{}\n");
  }
  process.exit(0);
});
