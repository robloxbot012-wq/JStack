import { existsSync, readFileSync } from "node:fs";
import { resolveMonitorEndpoint } from "./runtime-config.mjs";

const LOCAL_TRAINING_STATUS_PATH = "A:\\qwen4-lora\\state\\training-status.json";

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

  // Fast path on Windows ServerPC: read local training-status.json directly
  if (process.platform === "win32") {
    try {
      if (existsSync(LOCAL_TRAINING_STATUS_PATH)) {
        const ts = JSON.parse(readFileSync(LOCAL_TRAINING_STATUS_PATH, "utf8"));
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
    const state = String(snap.trainingStatus.state || "idle").trim().toLowerCase();
    const stage = String(snap.trainingStatus.stage || "").trim();
    const active = state === "running" || state === "evaluating";
    return { active, state, stage };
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
