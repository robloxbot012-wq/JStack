import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getModelName, resolveMonitorEndpoint, STATE_DIR } from "./runtime-config.mjs";
import { getCircuitBreakerReason } from "./circuit-breaker.mjs";

const LOCAL_TRAINING_STATUS_PATH = "A:\\qwen4-lora\\state\\training-status.json";
const LOCAL_CONTINUOUS_MODE_PATH = "A:\\qwen4-lora\\state\\continuous-mode.json";
const ACTIVE_MODEL_PATH = join(STATE_DIR, "active-model.json");
const CACHE_DIR = join(STATE_DIR, "cache");

export function syncActiveModelFromStatus(ts) {
  try {
    const digest = String(ts?.activeModelDigest || "").trim();
    const version = String(ts?.activeVersion || "base").trim() || "base";
    if (!digest) return;
    let curDigest = "";
    if (existsSync(ACTIVE_MODEL_PATH)) {
      try {
        const cur = JSON.parse(readFileSync(ACTIVE_MODEL_PATH, "utf8"));
        curDigest = String(cur?.digest || "").trim();
      } catch {}
    }
    if (curDigest !== digest) {
      mkdirSync(STATE_DIR, { recursive: true });
      writeFileSync(
        ACTIVE_MODEL_PATH,
        JSON.stringify({ model: getModelName(), version, digest, syncedUtc: new Date().toISOString() }, null, 2),
        "utf8"
      );
      if (existsSync(CACHE_DIR)) {
        for (const fn of readdirSync(CACHE_DIR)) {
          try { unlinkSync(join(CACHE_DIR, fn)); } catch {}
        }
      }
    }
  } catch {}
}

export function inQuietHours() {
  if (process.env.LOCAL_AIDE_IGNORE_QUIET === "1") return false;
  if (process.env.LOCAL_AIDE_FORCE_QUIET === "1") return true;
  const utc8 = new Date(Date.now() + 8 * 3600 * 1000);
  const hm = utc8.getUTCHours() * 100 + utc8.getUTCMinutes();
  return hm >= 30 && hm < 600;
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function getTrainingStatus() {
  if (process.env.LOCAL_AIDE_FORCE_TRAINING === "1") {
    return { active: true, state: "running", stage: "forced_test" };
  }
  if (process.env.LOCAL_AIDE_IGNORE_TRAINING === "1") {
    return { active: false, state: "idle", stage: "" };
  }

  // Fast path on Windows ServerPC: read continuous-mode.json & training-status.json directly
  if (process.platform === "win32") {
    try {
      if (existsSync(LOCAL_CONTINUOUS_MODE_PATH)) {
        const cm = JSON.parse(readFileSync(LOCAL_CONTINUOUS_MODE_PATH, "utf8"));
        if (cm?.continuousEnabled === true) {
          return { active: true, state: "running", stage: "continuous" };
        }
      }
    } catch {}
    try {
      if (existsSync(LOCAL_TRAINING_STATUS_PATH)) {
        const ts = JSON.parse(readFileSync(LOCAL_TRAINING_STATUS_PATH, "utf8"));
        syncActiveModelFromStatus(ts);
        if (ts?.continuousEnabled === true) {
          return { active: true, state: "running", stage: String(ts?.stage || "continuous") };
        }
        const state = String(ts?.state || "idle").trim().toLowerCase();
        const stage = String(ts?.stage || "").trim();
        const pid = Number(ts?.pid || 0);
        if (state === "running" || state === "evaluating") {
          if (pid > 0 && isPidAlive(pid)) {
            return { active: true, state, stage };
          }
          return { active: false, state: "idle", stage: "" };
        }
        return { active: false, state, stage };
      }
    } catch {}
  }

  // LAN / Remote HTTPS path: query LocalAideMonitor /stats
  const mon = await resolveMonitorEndpoint();
  const snap = mon?.snapshot;
  if (snap && snap.trainingStatus) {
    syncActiveModelFromStatus(snap.trainingStatus);
    const state = String(snap.trainingStatus.state || "idle").trim().toLowerCase();
    const stage = String(snap.trainingStatus.stage || "").trim();
    const contArmed = Boolean(snap.trainingStatus.continuousEnabled);
    const active = contArmed || state === "running" || state === "evaluating";
    return { active, state, stage: stage || (contArmed ? "continuous" : "") };
  }

  return { active: false, state: "idle", stage: "" };
}

export async function getLocalAiDisabledReason() {
  if (inQuietHours()) {
    return "quiet hours (00:30-06:00 Asia/Shanghai) are active";
  }
  const ts = await getTrainingStatus();
  if (ts.active) {
    const detail = ts.stage ? `${ts.state}: ${ts.stage}` : ts.state;
    return `LoRA training is currently active on ServerPC (${detail})`;
  }
  return null;
}

export async function getGuardBypassReason() {
  const disabled = await getLocalAiDisabledReason();
  if (disabled) return disabled;
  return getCircuitBreakerReason();
}
