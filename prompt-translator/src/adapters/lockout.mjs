import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { join } from "node:path";

/**
 * Determine whether Asia/Shanghai (UTC+8) quiet hours (00:30-06:00) are active.
 * @param {number} [nowMs]
 * @returns {boolean}
 */
export function inQuietHours(nowMs = Date.now()) {
  if (process.env.LOCAL_AIDE_IGNORE_QUIET === "1") return false;
  if (process.env.LOCAL_AIDE_FORCE_QUIET === "1") return true;
  const utc8 = new Date(nowMs + 8 * 3600 * 1000);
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

export function httpJson(urlStr, { method = "GET", headers = {}, timeoutMs = 400 } = {}) {
  return new Promise((resolvePromise) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      return resolvePromise({ ok: false, status: 0, json: null });
    }
    const mod = parsed.protocol === "https:" ? https : http;
    let done = false;
    const finish = (res) => {
      if (!done) {
        done = true;
        resolvePromise(res);
      }
    };
    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          data += c;
          if (data.length > 512 * 1024) {
            req.destroy();
            finish({ ok: false, status: res.statusCode || 0, json: null });
          }
        });
        res.on("end", () => {
          let json = null;
          try { json = JSON.parse(data); } catch {}
          const status = res.statusCode || 0;
          finish({ ok: status >= 200 && status < 300, status, json });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      finish({ ok: false, status: 0, json: null });
    });
    req.on("error", () => finish({ ok: false, status: 0, json: null }));
    req.end();
  });
}

async function queryMonitorTrainingStatus(config) {
  if (!config.isCloud && process.env.LOCAL_AIDE_FORCE_REMOTE !== "1") {
    for (const host of config.hosts) {
      const timeoutMs = host === "127.0.0.1" ? 150 : 350;
      const res = await httpJson(`http://${host}:${config.monitorPort}/stats`, { timeoutMs });
      if (res.ok && res.json && typeof res.json === "object") {
        const ts = res.json.trainingStatus;
        if (ts) {
          const state = String(ts.state || "idle").trim().toLowerCase();
          const stage = String(ts.stage || "").trim();
          const contArmed = Boolean(ts.continuousEnabled);
          const active = contArmed || state === "running" || state === "evaluating";
          return { active, state, stage: stage || (contArmed ? "continuous" : "") };
        }
        return { active: false, state: "idle", stage: "" };
      }
    }
  }

  if (config.remote) {
    const headers = config.remote.token ? { Authorization: `Bearer ${config.remote.token}` } : {};
    const res = await httpJson(`${config.remote.url}/stats`, { headers, timeoutMs: 1200 });
    if (res.ok && res.json?.trainingStatus) {
      const ts = res.json.trainingStatus;
      const state = String(ts.state || "idle").trim().toLowerCase();
      const stage = String(ts.stage || "").trim();
      const contArmed = Boolean(ts.continuousEnabled);
      const active = contArmed || state === "running" || state === "evaluating";
      return { active, state, stage: stage || (contArmed ? "continuous" : "") };
    }
  }

  return { active: false, state: "idle", stage: "" };
}

/**
 * Detect quiet-hours and ServerPC LoRA training lockouts before touching Ollama.
 * Matches local-aide/scripts/training-guard.mjs semantics including authoritative
 * local A:\qwen4-lora\state short-circuiting when present.
 * @param {ReturnType<import("./config.mjs").loadRuntimeConfig>} config
 * @param {{ nowMs?: number }} [opts]
 * @returns {Promise<{ locked: boolean, code: string | null, reason: string | null }>}
 */
export async function checkLockout(config, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  if (inQuietHours(nowMs)) {
    return {
      locked: true,
      code: "locked_out_quiet_hours",
      reason: "quiet hours (00:30-06:00 Asia/Shanghai) are active",
    };
  }

  if (process.env.LOCAL_AIDE_FORCE_TRAINING === "1") {
    return {
      locked: true,
      code: "locked_out_lora_training",
      reason: "LoRA training is currently active on ServerPC (running: forced_test)",
    };
  }

  if (process.env.LOCAL_AIDE_IGNORE_TRAINING === "1") {
    return { locked: false, code: null, reason: null };
  }

  if (process.platform === "win32") {
    const loraStateDir = process.env.PROMPT_TRANSLATOR_LORA_STATE_DIR || "A:\\qwen4-lora\\state";
    const contPath = join(loraStateDir, "continuous-mode.json");
    const statusPath = join(loraStateDir, "training-status.json");

    try {
      if (existsSync(contPath)) {
        const cm = JSON.parse(readFileSync(contPath, "utf8"));
        if (cm?.continuousEnabled === true) {
          return {
            locked: true,
            code: "locked_out_lora_training",
            reason: "LoRA training is currently active on ServerPC (running: continuous)",
          };
        }
      }
    } catch {}

    try {
      if (existsSync(statusPath)) {
        const ts = JSON.parse(readFileSync(statusPath, "utf8"));
        if (ts?.continuousEnabled === true) {
          const stage = String(ts?.stage || "continuous").trim();
          return {
            locked: true,
            code: "locked_out_lora_training",
            reason: `LoRA training is currently active on ServerPC (running: ${stage})`,
          };
        }
        const state = String(ts?.state || "idle").trim().toLowerCase();
        const stage = String(ts?.stage || "").trim();
        const pid = Number(ts?.pid || 0);
        if (state === "running" || state === "evaluating") {
          if (pid > 0 && isPidAlive(pid)) {
            return {
              locked: true,
              code: "locked_out_lora_training",
              reason: `LoRA training is currently active on ServerPC (${stage ? `${state}: ${stage}` : state})`,
            };
          }
          // Authoritative local file with dead PID -> unlocked without extra Monitor probe.
          return { locked: false, code: null, reason: null };
        }
        // Authoritative local file reporting idle -> short-circuit immediately.
        return { locked: false, code: null, reason: null };
      }
    } catch {}
  }

  const mon = await queryMonitorTrainingStatus(config);
  if (mon.active) {
    return {
      locked: true,
      code: "locked_out_lora_training",
      reason: `LoRA training is currently active on ServerPC (${mon.stage ? `${mon.state}: ${mon.stage}` : mon.state})`,
    };
  }

  return { locked: false, code: null, reason: null };
}
