import {
  DEFAULT_CB_COOLDOWN_MS,
  DEFAULT_CB_FAILURE_THRESHOLD,
  DEFAULT_CB_PROBE_LEASE_MS,
  SCHEMA_VERSION,
} from "./types.mjs";

export const DEFAULT_CIRCUIT_POLICY = Object.freeze({
  failureThreshold: DEFAULT_CB_FAILURE_THRESHOLD,
  cooldownMs: DEFAULT_CB_COOLDOWN_MS,
  probeLeaseMs: DEFAULT_CB_PROBE_LEASE_MS,
});

const VALID_STATUSES = new Set(["closed", "open", "half_open"]);

export function createInitialCircuitState(nowMs = 0) {
  return {
    schemaVersion: SCHEMA_VERSION,
    status: "closed",
    consecutiveFailures: 0,
    openedAtMs: null,
    cooldownUntilMs: null,
    probeStartedAtMs: null,
    lastFailureCode: null,
    lastFailureHost: null,
    updatedAtMs: Number.isFinite(nowMs) ? nowMs : 0,
  };
}

export function normalizeCircuitState(raw, nowMs = 0) {
  const base = createInitialCircuitState(nowMs);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  if (raw.schemaVersion !== SCHEMA_VERSION) return base;
  const status = VALID_STATUSES.has(raw.status) ? raw.status : "closed";
  const numOrNull = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    schemaVersion: SCHEMA_VERSION,
    status,
    consecutiveFailures:
      typeof raw.consecutiveFailures === "number" && Number.isFinite(raw.consecutiveFailures) && raw.consecutiveFailures >= 0
        ? Math.floor(raw.consecutiveFailures)
        : 0,
    openedAtMs: numOrNull(raw.openedAtMs),
    cooldownUntilMs: numOrNull(raw.cooldownUntilMs),
    probeStartedAtMs: numOrNull(raw.probeStartedAtMs),
    lastFailureCode: typeof raw.lastFailureCode === "string" ? raw.lastFailureCode : null,
    lastFailureHost: typeof raw.lastFailureHost === "string" ? raw.lastFailureHost : null,
    updatedAtMs: numOrNull(raw.updatedAtMs) ?? base.updatedAtMs,
  };
}

/**
 * Classify Ollama transport response into exhaustive failure categories.
 * Exact codebase lockout codes ("locked_out_quiet_hours", "locked_out_lora_training")
 * and HTTP 400 schema errors never trip the transport circuit breaker.
 * @param {{ ok?: boolean, code?: string, status?: number, rawBody?: string } | null} res
 * @returns {"ok" | "lockout" | "client_schema" | "transient"}
 */
export function classifyTransportFailure(res) {
  if (res?.ok) return "ok";
  const code = String(res?.code || "");
  if (code.startsWith("locked_out")) return "lockout";
  if (
    res?.status === 503 &&
    typeof res?.rawBody === "string" &&
    res.rawBody.toLowerCase().includes("local-aide disabled:")
  ) {
    return "lockout";
  }
  if (
    res?.status === 400 &&
    typeof res?.rawBody === "string" &&
    /format|schema/i.test(res.rawBody)
  ) {
    return "client_schema";
  }
  if (code === "invalid_output" || code === "http_4xx") {
    return "client_schema";
  }
  return "transient";
}

export function evaluateCircuit(state, nowMs, policy = DEFAULT_CIRCUIT_POLICY) {
  const s = normalizeCircuitState(state, nowMs);
  const probeLeaseMs = Math.max(1000, Number(policy?.probeLeaseMs) || DEFAULT_CB_PROBE_LEASE_MS);

  if (s.status === "closed") {
    return { allow: true, nextState: s, changed: false, decision: "allow_closed", cooldownRemainingMs: 0 };
  }

  if (s.status === "open") {
    const until = s.cooldownUntilMs ?? 0;
    if (nowMs < until) {
      return {
        allow: false,
        nextState: s,
        changed: false,
        decision: "fast_fail_open",
        cooldownRemainingMs: Math.max(0, until - nowMs),
      };
    }
    const nextState = {
      ...s,
      status: "half_open",
      probeStartedAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    return { allow: true, nextState, changed: true, decision: "allow_probe", cooldownRemainingMs: 0 };
  }

  // half_open: best-effort stampede guard using probe lease
  const leaseEnd = (s.probeStartedAtMs ?? 0) + probeLeaseMs;
  if (s.probeStartedAtMs !== null && nowMs < leaseEnd) {
    return {
      allow: false,
      nextState: s,
      changed: false,
      decision: "fast_fail_probe_inflight",
      cooldownRemainingMs: Math.max(0, leaseEnd - nowMs),
    };
  }
  const nextState = {
    ...s,
    status: "half_open",
    probeStartedAtMs: nowMs,
    updatedAtMs: nowMs,
  };
  return { allow: true, nextState, changed: true, decision: "allow_probe", cooldownRemainingMs: 0 };
}

export function recordCircuitOutcome(state, outcome, nowMs, policy = DEFAULT_CIRCUIT_POLICY) {
  const s = normalizeCircuitState(state, nowMs);
  if (outcome?.ok) {
    return {
      ...createInitialCircuitState(nowMs),
      updatedAtMs: nowMs,
    };
  }
  if (!outcome?.transient) {
    return s;
  }

  const threshold = Math.max(1, Number(policy?.failureThreshold) || DEFAULT_CB_FAILURE_THRESHOLD);
  const cooldownMs = Math.max(1000, Number(policy?.cooldownMs) || DEFAULT_CB_COOLDOWN_MS);
  const nextFailures = s.consecutiveFailures + 1;
  const shouldOpen = s.status === "half_open" || nextFailures >= threshold;

  return {
    ...s,
    status: shouldOpen ? "open" : "closed",
    consecutiveFailures: nextFailures,
    openedAtMs: shouldOpen ? nowMs : s.openedAtMs,
    cooldownUntilMs: shouldOpen ? nowMs + cooldownMs : null,
    probeStartedAtMs: null,
    lastFailureCode: outcome.code || "transient",
    lastFailureHost: outcome.host || null,
    updatedAtMs: nowMs,
  };
}
