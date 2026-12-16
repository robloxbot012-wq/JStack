import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { STATE_DIR } from "./runtime-config.mjs";

const FAILURE_WINDOW_MS = 3 * 60 * 1000;
const DEFAULT_COOLDOWN_MS = 120 * 1000;

function circuitFilePath() {
  return process.env.LOCAL_AIDE_CIRCUIT_FILE || join(STATE_DIR, "circuit-breaker.json");
}

function cooldownMsDefault() {
  const envVal = Number(process.env.LOCAL_AIDE_CIRCUIT_COOLDOWN_MS || 0);
  return Number.isFinite(envVal) && envVal >= 1000 ? envVal : DEFAULT_COOLDOWN_MS;
}

export function readCircuitState() {
  const p = circuitFilePath();
  try {
    if (!existsSync(p)) return { consecutiveFailures: 0, openUntilMs: 0, lastFailureMs: 0, lastError: "" };
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    return {
      consecutiveFailures: Number(parsed?.consecutiveFailures || 0),
      openUntilMs: Number(parsed?.openUntilMs || 0),
      lastFailureMs: Number(parsed?.lastFailureMs || 0),
      lastError: String(parsed?.lastError || ""),
    };
  } catch {
    return { consecutiveFailures: 0, openUntilMs: 0, lastFailureMs: 0, lastError: "" };
  }
}

function writeCircuitState(st) {
  try {
    const p = circuitFilePath();
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify({ ...st, updatedUtc: new Date().toISOString() }, null, 2), "utf8");
  } catch {}
}

export function getCircuitBreakerReason() {
  if (process.env.LOCAL_AIDE_IGNORE_CIRCUIT === "1") return null;
  if (process.env.LOCAL_AIDE_FORCE_CIRCUIT === "1") return "circuit-breaker open (forced test)";
  const st = readCircuitState();
  const remMs = st.openUntilMs - Date.now();
  if (remMs > 0) {
    const remSec = Math.max(1, Math.ceil(remMs / 1000));
    const detail = st.lastError ? `: ${st.lastError.slice(0, 80)}` : "";
    return `circuit-breaker open (${remSec}s remaining${detail})`;
  }
  return null;
}

// Test runs (LOCAL_AIDE_TEST=1) must never touch the production breaker file;
// tests that exercise the breaker set LOCAL_AIDE_CIRCUIT_FILE to a temp path.
function isIsolatedTestRun() {
  return process.env.LOCAL_AIDE_TEST === "1" && !process.env.LOCAL_AIDE_CIRCUIT_FILE;
}

export function recordLocalSuccess() {
  if (isIsolatedTestRun()) return;
  const st = readCircuitState();
  if (st.consecutiveFailures > 0 || st.openUntilMs > 0) {
    writeCircuitState({ consecutiveFailures: 0, openUntilMs: 0, lastFailureMs: 0, lastError: "" });
  }
}

export function recordLocalFailure(reason = "timeout", { immediateOpen = false, cooldownMs = 0 } = {}) {
  if (isIsolatedTestRun()) return readCircuitState();
  const now = Date.now();
  const prev = readCircuitState();
  const withinWindow = prev.lastFailureMs > 0 && now - prev.lastFailureMs <= FAILURE_WINDOW_MS;
  const failures = withinWindow ? prev.consecutiveFailures + 1 : 1;
  const shouldOpen = immediateOpen || failures >= 2;
  const cd = cooldownMs > 0 ? cooldownMs : cooldownMsDefault();
  const next = {
    consecutiveFailures: failures,
    openUntilMs: shouldOpen ? now + cd : prev.openUntilMs,
    lastFailureMs: now,
    lastError: String(reason || "local failure").replace(/\s+/g, " ").trim().slice(0, 140),
  };
  writeCircuitState(next);
  return next;
}

export function resetCircuitBreaker() {
  try {
    const p = circuitFilePath();
    if (existsSync(p)) unlinkSync(p);
  } catch {}
}
