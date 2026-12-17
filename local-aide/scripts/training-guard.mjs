import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  getModelName,
  isPidAlive,
  isTestIsolated,
  resolveMonitorEndpoint,
  resolveStateDir,
  writeFileAtomic,
} from "./runtime-config.mjs";
import { getCircuitBreakerReason } from "./circuit-breaker.mjs";

function getTrainingRootDir() {
  return process.env.LOCAL_AIDE_TRAINING_DIR || "A:\\qwen4-lora";
}

function getLocalTrainingStatusPath() {
  return join(getTrainingRootDir(), "state", "training-status.json");
}

function getLocalContinuousModePath() {
  return join(getTrainingRootDir(), "state", "continuous-mode.json");
}

export function syncActiveModelFromStatus(ts) {
  if (isTestIsolated()) return;
  try {
    const stateDir = resolveStateDir();
    const activeModelPath = join(stateDir, "active-model.json");
    const cacheDir = join(stateDir, "cache");
    const digest = String(ts?.activeModelDigest || "").trim();
    const version = String(ts?.activeVersion || "base").trim() || "base";
    if (!digest) return;
    let curDigest = "";
    if (existsSync(activeModelPath)) {
      try {
        const cur = JSON.parse(readFileSync(activeModelPath, "utf8"));
        curDigest = String(cur?.digest || "").trim();
      } catch {}
    }
    if (curDigest !== digest) {
      writeFileAtomic(
        activeModelPath,
        JSON.stringify({ model: getModelName(), version, digest, syncedUtc: new Date().toISOString() }, null, 2)
      );
      if (existsSync(cacheDir)) {
        for (const fn of readdirSync(cacheDir)) {
          try { unlinkSync(join(cacheDir, fn)); } catch {}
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

export async function getTrainingStatus() {
  if (process.env.LOCAL_AIDE_FORCE_TRAINING === "1") {
    return { active: true, state: "running", stage: "forced_test" };
  }
  if (process.env.LOCAL_AIDE_IGNORE_TRAINING === "1") {
    return { active: false, state: "idle", stage: "" };
  }

  // Fast path on Windows ServerPC: read continuous-mode.json & training-status.json directly
  if (process.platform === "win32") {
    const contPath = getLocalContinuousModePath();
    const statusPath = getLocalTrainingStatusPath();
    try {
      if (existsSync(contPath)) {
        const cm = JSON.parse(readFileSync(contPath, "utf8"));
        if (cm?.continuousEnabled === true) {
          return { active: true, state: "running", stage: "continuous" };
        }
      }
    } catch {}
    try {
      if (existsSync(statusPath)) {
        const ts = JSON.parse(readFileSync(statusPath, "utf8"));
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
