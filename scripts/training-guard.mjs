import { existsSync, readFileSync } from "node:fs";
import http from "node:http";

const LOCAL_TRAINING_STATUS_PATH = "A:\\qwen4-lora\\state\\training-status.json";
const MONITOR_HOSTS = ["127.0.0.1", "192.168.137.1", "192.168.1.29"];
const MONITOR_PORT = 11435;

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

function fetchMonitorStats(host, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (val) => {
      if (!done) {
        done = true;
        resolve(val);
      }
    };
    const req = http.request(
      {
        hostname: host,
        port: MONITOR_PORT,
        path: "/stats",
        method: "GET",
        timeout: timeoutMs,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return finish(null);
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          body += c;
          if (body.length > 512 * 1024) {
            req.destroy();
            finish(null);
          }
        });
        res.on("end", () => {
          try {
            finish(JSON.parse(body));
          } catch {
            finish(null);
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      finish(null);
    });
    req.on("error", () => finish(null));
    req.end();
  });
}

export async function getTrainingStatus() {
  if (process.env.LOCAL_AIDE_FORCE_TRAINING === "1") {
    return { active: true, state: "running", stage: "forced_test" };
  }
  if (process.env.LOCAL_AIDE_IGNORE_TRAINING === "1") {
    return { active: false, state: "idle", stage: "" };
  }

  // Fast path on ServerPC: read local training-status.json directly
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

  // LAN path (client PC): query LocalAideMonitor /stats
  for (const host of MONITOR_HOSTS) {
    const snap = await fetchMonitorStats(host, host === "127.0.0.1" ? 150 : 350);
    if (snap && snap.trainingStatus) {
      const state = String(snap.trainingStatus.state || "idle").trim().toLowerCase();
      const stage = String(snap.trainingStatus.stage || "").trim();
      const active = state === "running" || state === "evaluating";
      return { active, state, stage };
    }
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
