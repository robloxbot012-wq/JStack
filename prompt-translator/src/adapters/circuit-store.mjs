import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createInitialCircuitState,
  DEFAULT_CIRCUIT_POLICY,
  evaluateCircuit,
  normalizeCircuitState,
  recordCircuitOutcome,
} from "../core/circuit-breaker.mjs";
import { atomicWriteFileSync } from "./config.mjs";

export function getCircuitStatePath(homeDir) {
  return join(homeDir, "state", "circuit-breaker.json");
}

export function createCircuitStore(homeDir, policy = DEFAULT_CIRCUIT_POLICY) {
  const path = getCircuitStatePath(homeDir);

  function load(nowMs = Date.now()) {
    try {
      if (!existsSync(path)) return createInitialCircuitState(nowMs);
      const parsed = JSON.parse(readFileSync(path, "utf8"));
      return normalizeCircuitState(parsed, nowMs);
    } catch {
      return createInitialCircuitState(nowMs);
    }
  }

  function save(state) {
    try {
      atomicWriteFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
    } catch {
      // Fail-open: never break a hook turn if state persistence fails.
    }
  }

  function reset(nowMs = Date.now()) {
    const fresh = createInitialCircuitState(nowMs);
    save(fresh);
    return fresh;
  }

  function evaluateAndReserve(nowMs = Date.now()) {
    const current = load(nowMs);
    const res = evaluateCircuit(current, nowMs, policy);
    if (res.changed) {
      save(res.nextState);
    }
    return res;
  }

  function recordOutcome(outcome, nowMs = Date.now()) {
    const current = load(nowMs);
    const next = recordCircuitOutcome(current, outcome, nowMs, policy);
    if (next !== current) {
      save(next);
    }
    return next;
  }

  return { path, load, save, reset, evaluateAndReserve, recordOutcome };
}
