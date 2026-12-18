import { SCHEMA_VERSION } from "./types.mjs";

export const TELEMETRY_ALLOWED_FIELDS = Object.freeze([
  "schemaVersion",
  "ts",
  "editor",
  "outcome",
  "code",
  "endpointMode",
  "host",
  "model",
  "elapsedMs",
  "promptLen",
  "outputLen",
  "doneReason",
  "circuitState",
  "retried",
  "mode",
]);

const VALID_EDITORS = new Set(["antigravity", "cursor", "claude", "codex", "cli"]);
const VALID_OUTCOMES = new Set(["auto_apply", "pause_preview", "pass_through", "fallback", "error"]);
const VALID_ENDPOINT_MODES = new Set(["local", "lan", "remote"]);
const VALID_CIRCUIT_STATES = new Set(["closed", "open", "half_open"]);
const VALID_MODES = new Set(["backend_silent", "review_preview"]);

function safeStr(v, maxLen = 80) {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

function safeHost(v) {
  const s = safeStr(v, 256);
  if (!s) return null;
  const noProto = s.replace(/^[a-z]+:\/\//i, "");
  const authority = noProto.split(/[/?#]/)[0] || "";
  const hostPart = authority.includes("@") ? authority.split("@").pop() : authority;
  return hostPart ? hostPart.slice(0, 128) : null;
}

function safeInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
}

/**
 * Construct a closed-allowlist TelemetryEvent.
 * Structurally excludes prompts, workspace content, tokens, and stack traces.
 */
export function buildTelemetryEvent(input, nowIso = new Date().toISOString()) {
  const raw = input && typeof input === "object" ? input : {};
  return {
    schemaVersion: SCHEMA_VERSION,
    ts: typeof raw.ts === "string" && raw.ts.trim() ? raw.ts.trim().slice(0, 40) : nowIso,
    editor: VALID_EDITORS.has(raw.editor) ? raw.editor : "cli",
    outcome: VALID_OUTCOMES.has(raw.outcome) ? raw.outcome : "error",
    code: safeStr(raw.code, 64),
    endpointMode: VALID_ENDPOINT_MODES.has(raw.endpointMode) ? raw.endpointMode : null,
    host: safeHost(raw.host),
    model: safeStr(raw.model, 80),
    elapsedMs: safeInt(raw.elapsedMs),
    promptLen: safeInt(raw.promptLen),
    outputLen: safeInt(raw.outputLen),
    doneReason: safeStr(raw.doneReason, 32),
    circuitState: VALID_CIRCUIT_STATES.has(raw.circuitState) ? raw.circuitState : null,
    retried: Boolean(raw.retried),
    mode: VALID_MODES.has(raw.mode) ? raw.mode : null,
  };
}

export function computePercentile(sortedValues, p) {
  if (!Array.isArray(sortedValues) || sortedValues.length === 0) return null;
  const clamped = Math.min(100, Math.max(0, Number(p) || 0));
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((clamped / 100) * sortedValues.length) - 1)
  );
  return sortedValues[idx];
}

/**
 * Aggregate telemetry events into honest summary statistics.
 * Returns null for successRate, p50Ms, and p95Ms when no relevant events exist.
 */
export function summarizeTelemetryEvents(events, opts = {}) {
  const list = Array.isArray(events) ? events : [];
  const windowLimit = Number.isFinite(opts.windowLimit) && opts.windowLimit > 0 ? opts.windowLimit : list.length;
  const slice = windowLimit < list.length ? list.slice(-windowLimit) : list;

  if (slice.length === 0) {
    return {
      totalTurns: 0,
      windowCount: 0,
      outcomes: {},
      successRate: null,
      p50Ms: null,
      p95Ms: null,
      retriedCount: 0,
      topErrorCodes: [],
      lastTurnTs: null,
    };
  }

  const outcomes = {};
  const errorCounts = new Map();
  const latencies = [];
  let translatedAttempts = 0;
  let translatedSuccesses = 0;
  let retriedCount = 0;

  for (const ev of slice) {
    const out = ev?.outcome || "error";
    outcomes[out] = (outcomes[out] || 0) + 1;
    if (ev?.retried) retriedCount += 1;

    if (out === "auto_apply" || out === "pause_preview") {
      translatedAttempts += 1;
      translatedSuccesses += 1;
      if (typeof ev.elapsedMs === "number" && ev.elapsedMs > 0) {
        latencies.push(ev.elapsedMs);
      }
    } else if (out === "fallback" || out === "error") {
      translatedAttempts += 1;
      const code = ev?.code || out;
      errorCounts.set(code, (errorCounts.get(code) || 0) + 1);
      if (typeof ev.elapsedMs === "number" && ev.elapsedMs > 0) {
        latencies.push(ev.elapsedMs);
      }
    }
  }

  latencies.sort((a, b) => a - b);
  const topErrorCodes = [...errorCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([code, count]) => ({ code, count }));

  return {
    totalTurns: list.length,
    windowCount: slice.length,
    outcomes,
    successRate:
      translatedAttempts > 0 ? Number(((translatedSuccesses / translatedAttempts) * 100).toFixed(1)) : null,
    p50Ms: computePercentile(latencies, 50),
    p95Ms: computePercentile(latencies, 95),
    retriedCount,
    topErrorCodes,
    lastTurnTs: slice[slice.length - 1]?.ts || null,
  };
}
