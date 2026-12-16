import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isOllamaReachable } from "./runtime-config.mjs";
import { getGuardBypassReason } from "./training-guard.mjs";
import { logHookBlock } from "./hook-audit.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");
const STATE_DIR = join(ROOT_DIR, "state");
const OPTOUT_DIR = join(STATE_DIR, "optout");
const LAST_AGENTS_FILE = join(STATE_DIR, "last-agents.txt");
const CONFIG_PATH = join(ROOT_DIR, "swarm-config.json");

const MAX_AGE_MS = 30 * 60 * 1000;
const OPTOUT_TTL_MS = 2 * 60 * 60 * 1000;
const TEDIOUS_LOCAL_RX = /\b(docs?|readme|unit[\s-]?tests?|boilerplate|crud|bulk[\s-]?rename|comments?|docstrings?|formatting|lint[\s-]?cleanup|migrat|config|schema|repetitive|changelog)\b/i;
const COMPLEX_CLOUD_RX = /\b(architect|race[\s-]?condition|oom|kernel|ssh|live[\s-]?debug|security[\s-]?audit|deadlock|compil|gpu[\s-]?driver|deploy|tunnel|investigat|root[\s-]?cause|diagnos)\b/i;

const platformIdx = process.argv.indexOf("--platform");
const platform = platformIdx >= 0 ? process.argv[platformIdx + 1] : "antigravity";

function loadConfig() {
  try {
    if (existsSync(CONFIG_PATH)) return JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch {}
  return {
    localAgentsFirst: 4,
    modelLadder: [
      "Claude Opus 5.5 (High)",
      "Gemini 4 Carbon (High)",
      "Gemini 4 Carbon (Medium)",
      "Gemini 4 Neon (High)",
      "Gemini 4 Neon (Medium)",
      "Gemini 4 Hydrogen (High)",
      "Gemini 4 Hydrogen (Medium)",
      "Gemini 4 Hydrogen (Low)",
    ],
    tiersBelowOrchestrator: 1,
    cloudModelFloor: "Gemini 4 Hydrogen (Medium)",
  };
}

function normModel(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function findLadderIndex(modelStr, ladder) {
  const n = normModel(modelStr);
  if (!n) return -1;
  for (let i = 0; i < ladder.length; i++) {
    if (normModel(ladder[i]) === n) return i;
  }
  return -1;
}

function readLastModelFromTranscript(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return "";
  try {
    const st = statSync(transcriptPath);
    const readLen = Math.min(st.size, 65536);
    const buf = Buffer.alloc(readLen);
    const fd = openSync(transcriptPath, "r");
    try {
      readSync(fd, buf, 0, readLen, Math.max(0, st.size - readLen));
    } finally {
      closeSync(fd);
    }
    const text = buf.toString("utf8");
    const matches = [...text.matchAll(/"model"\s*:\s*"([^"]+)"/g)];
    for (let i = matches.length - 1; i >= 0; i--) {
      const val = matches[i][1];
      if (val && val.toLowerCase() !== "auto") return val;
    }
  } catch {}
  return "";
}

function resolveLowerModel(payload, requestedModel, cfg) {
  const ladder = Array.isArray(cfg.modelLadder) ? cfg.modelLadder : [];
  if (ladder.length === 0) return null;
  const tiers = Math.max(1, Number(cfg.tiersBelowOrchestrator || 1));

  let orch = String(payload.modelName || payload.model || "").trim();
  if (!orch || orch.toLowerCase() === "auto") {
    orch = readLastModelFromTranscript(String(payload.transcriptPath || payload.transcript_path || ""));
  }
  const orchIdx = findLadderIndex(orch, ladder);
  if (orchIdx < 0) return null;

  const floorIdx = cfg.cloudModelFloor ? findLadderIndex(cfg.cloudModelFloor, ladder) : -1;
  const maxAllowedIdx = floorIdx >= 0 ? floorIdx : ladder.length - 1;
  const targetIdx = Math.min(maxAllowedIdx, Math.min(ladder.length - 1, orchIdx + tiers));
  const reqIdx = findLadderIndex(requestedModel, ladder);

  // Rewrite if no model given, unrecognized, above target (too expensive), or below cloudModelFloor (too weak)
  if (!requestedModel || reqIdx < 0 || reqIdx < targetIdx || (floorIdx >= 0 && reqIdx > floorIdx)) {
    return ladder[targetIdx];
  }
  return null;
}

function inQuietHours() {
  if (process.env.LOCAL_AIDE_IGNORE_QUIET === "1") return false;
  const utc8 = new Date(Date.now() + 8 * 3600 * 1000);
  const hm = utc8.getUTCHours() * 100 + utc8.getUTCMinutes();
  return hm >= 30 && hm < 600;
}

function isOptOutText(text) {
  return /^\s*\/local-aide(\b|[\s,.;:!?]|$)/i.test(String(text || ""));
}

function checkOptout(payload) {
  const text = String(payload.lastUserInput || payload.prompt || "");
  const raw = String(payload.conversationId || payload.conversation_id || payload.session_id || platform);
  const flagPath = join(OPTOUT_DIR, raw.replace(/[^a-zA-Z0-9_-]/g, "_") + ".flag");
  if (isOptOutText(text)) {
    try {
      mkdirSync(OPTOUT_DIR, { recursive: true });
      writeFileSync(flagPath, new Date().toISOString(), "utf8");
    } catch {}
    return true;
  }
  if (existsSync(flagPath)) {
    try {
      if (Date.now() - statSync(flagPath).mtimeMs <= OPTOUT_TTL_MS) return true;
    } catch {}
  }
  return false;
}

function checkPort(host, port, timeoutMs = 250) {
  return new Promise((resolvePromise) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (!done) {
        done = true;
        sock.destroy();
        resolvePromise(ok);
      }
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
    sock.connect(port, host);
  });
}

function allow(rewriteModel = null, cursorToolInput = null) {
  if (platform === "cursor") {
    const out = { permission: "allow" };
    if (rewriteModel && cursorToolInput && typeof cursorToolInput === "object") {
      out.updated_input = { ...cursorToolInput, model: rewriteModel };
    }
    process.stdout.write(JSON.stringify(out) + "\n");
  } else {
    const out = { decision: "allow" };
    if (rewriteModel) out.overwrite = { model: rewriteModel };
    process.stdout.write(JSON.stringify(out) + "\n");
  }
  process.exit(0);
}

function deny(reason, target = "") {
  logHookBlock({ hook: "swarm", platform, tool: platform === "cursor" ? "Task" : "swarm", target, reason });
  if (platform === "cursor") {
    process.stdout.write(JSON.stringify({ permission: "deny", agent_message: reason, user_message: reason }) + "\n");
  } else {
    process.stdout.write(JSON.stringify({ decision: "deny", reason }) + "\n");
  }
  process.exit(0);
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (raw += c));
process.stdin.on("end", async () => {
  try {
    const payload = JSON.parse(raw || "{}");
    const args = payload.toolCall?.args || payload.tool_input || payload.input || {};
    if (platform !== "cursor") {
      const action = String(args.action || "").toLowerCase();
      if (action !== "add") return allow();
    }

    const cfg = loadConfig();
    const rewriteModel = resolveLowerModel(payload, String(args.model || "").trim(), cfg);

    if (platform === "cursor") {
      const subType = String(args.subagent_type || payload.subagent_type || "").trim().toLowerCase();
      if (/^(explore|research|browser|shell|firestore-rules-author|image-generator)$/i.test(subType)) {
        return allow(rewriteModel, payload.tool_input);
      }
    }

    // Step 1: Local agents first (skipped on /local-aide opt-out, quiet hours, active training, open circuit breaker, or ServerPC offline)
    const skipLocalCheck = checkOptout(payload) || Boolean(await getGuardBypassReason());
    if (!skipLocalCheck) {
      let hasLocalAgents = false;
      const convRaw = String(payload.conversationId || payload.conversation_id || payload.session_id || "");
      if (convRaw) {
        const convAgents = join(STATE_DIR, "sessions", convRaw.replace(/[^a-zA-Z0-9_-]/g, "_") + ".agents");
        if (existsSync(convAgents) && Date.now() - statSync(convAgents).mtimeMs <= MAX_AGE_MS) {
          hasLocalAgents = true;
        }
      }
      // Global fallback ONLY when the platform gives no conversation id; otherwise a local agent
      // started in any other chat (or by a verify run) within 30 min would bypass Stage 1 here.
      if (!hasLocalAgents && !convRaw && existsSync(LAST_AGENTS_FILE)) {
        if (Date.now() - statSync(LAST_AGENTS_FILE).mtimeMs <= MAX_AGE_MS) {
          hasLocalAgents = true;
        }
      }

      if (!hasLocalAgents) {
        if (await isOllamaReachable()) {
          const firstCount = Math.max(1, Number(cfg.localAgentsFirst || 4));
          return deny(
            `Blocked cloud swarm worker: Stage 1 requires spawning the first ${firstCount} sub-agents as real local qwen4 agents via local_agent(action="start", tasks=[...]) (or local_agent_start) FIRST. Assign them the LONG, TEDIOUS, EASY, token-heavy tasks (boilerplate, docs, tests, repetitive multi-file edits—never 5-second throwaway chores), then use Stage 2 dynamic routing (local qwen4 for tedious work + cloud workers floored at ${cfg.cloudModelFloor || "Gemini 4 Hydrogen (Medium)"} for complex work).`,
            String(args.name || args.description || "swarm-add")
          );
        }
      } else {
        // Stage 2: Dynamic routing after the first local sub-agents — always keep long/tedious/easy tasks on local qwen4
        const briefText = String(args.brief || args.prompt || args.description || "");
        const workerName = String(args.name || "");
        const isInfraRole = /^(monitor|narrator|verifier|reviewer)(-\d+)?$/i.test(workerName);
        if (!isInfraRole && briefText && TEDIOUS_LOCAL_RX.test(briefText) && !COMPLEX_CLOUD_RX.test(briefText)) {
          if (await isOllamaReachable()) {
            return deny(
              `Dynamic routing -> LOCAL qwen4: This task looks like a long/tedious/easy high-token task (docs, boilerplate, tests, formatting, config/schema, repetitive edits). Always route these to local_agent(action="start", tasks=[...]) (or local_agent_start) or local_analyze so cloud workers stay reserved for complex architecture, debugging, and high-judgment tasks.`,
              workerName || briefText.slice(0, 60)
            );
          }
        }
      }
    }

    // Step 2: Always enforce one-tier-lower cloud worker model
    return allow(rewriteModel, platform === "cursor" ? payload.tool_input : null);
  } catch {
    return allow();
  }
});
