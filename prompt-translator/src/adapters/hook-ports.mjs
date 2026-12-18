import { createCircuitStore } from "./circuit-store.mjs";
import { copyToClipboard } from "./clipboard-win.mjs";
import { checkLockout } from "./lockout.mjs";
import { callOllamaChat } from "./ollama-client.mjs";
import { computeScopeKeys } from "./state-store.mjs";
import { appendTelemetryEvent } from "./telemetry-store.mjs";
import { collectWorkspaceContext } from "./workspace-context.mjs";

/**
 * Live runTurn ports shared by every editor hook CLI.
 * @param {ReturnType<import("./config.mjs").loadRuntimeConfig>} config
 * @param {ReturnType<import("./state-store.mjs").createPendingStore>} store
 */
export function createLiveTurnPorts(config, store) {
  const circuitStore = config.circuitBreakerEnabled
    ? createCircuitStore(config.homeDir, {
        failureThreshold: config.cbFailureThreshold,
        cooldownMs: config.cbCooldownMs,
        probeLeaseMs: config.cbProbeLeaseMs,
      })
    : null;

  return {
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
    callOllama: (body, callOpts) => callOllamaChat(config, body, { ...callOpts, circuitStore }),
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
  };
}
