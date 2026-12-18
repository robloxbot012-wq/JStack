import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { isOllamaReachable, resolveStateDir, ROOT_DIR } from "./runtime-config.mjs";
import { getGuardBypassReason } from "./training-guard.mjs";
import { checkAndRecordOptout, runHookMain, sessionKey } from "./hook-common.mjs";

const CONFIG_PATH = join(ROOT_DIR, "swarm-config.json");
const MAX_AGE_MS = 30 * 60 * 1000;
const TEDIOUS_LOCAL_RX = /\b(docs?|readme|unit[\s-]?tests?|boilerplate|crud|bulk[\s-]?rename|comments?|docstrings?|formatting|lint[\s-]?cleanup|migrat|config|schema|repetitive|changelog)\b/i;
const COMPLEX_CLOUD_RX = /\b(architect|race[\s-]?condition|oom|kernel|ssh|live[\s-]?debug|security[\s-]?audit|deadlock|compil|gpu[\s-]?driver|deploy|tunnel|investigat|root[\s-]?cause|diagnos)\b/i;

function loadConfig() {
  try {
    if (existsSync(CONFIG_PATH)) return JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch {}
  return {
    localAgentsFirst: 5,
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

function resolveLowerModel(ev, requestedModel, cfg) {
  const ladder = Array.isArray(cfg.modelLadder) ? cfg.modelLadder : [];
  if (ladder.length === 0) return null;
  const tiers = Math.max(1, Number(cfg.tiersBelowOrchestrator || 1));

  let orch = String(ev.model || "").trim();
  if (!orch || orch.toLowerCase() === "auto") {
    orch = readLastModelFromTranscript(String(ev.transcriptPath || ""));
  }
  const orchIdx = findLadderIndex(orch, ladder);
  if (orchIdx < 0) return null;

  const floorIdx = cfg.cloudModelFloor ? findLadderIndex(cfg.cloudModelFloor, ladder) : -1;
  const maxAllowedIdx = floorIdx >= 0 ? floorIdx : ladder.length - 1;
  const targetIdx = Math.min(maxAllowedIdx, Math.min(ladder.length - 1, orchIdx + tiers));
  const reqIdx = findLadderIndex(requestedModel, ladder);

  if (!requestedModel || reqIdx < 0 || reqIdx < targetIdx || (floorIdx >= 0 && reqIdx > floorIdx)) {
    return ladder[targetIdx];
  }
  return null;
}

runHookMain(
  async (ev, { allow, rewriteInput, deny: emitDeny }) => {
    const args = ev.input || {};
    const toolLabel = ev.toolName || "subagent";
    const isInvokeSubagent = /^invoke_subagent$/i.test(ev.toolName || "");
    const allowWithModel = (rewriteModel = null) => {
      if (rewriteModel && ev.input && !isInvokeSubagent) {
        return rewriteInput(
          { model: rewriteModel },
          {
            tool: toolLabel,
            target: String(args.name || args.Role || args.description || "subagent"),
            reason: `Enforce one-tier-lower cloud worker model: ${rewriteModel}`,
          }
        );
      }
      return allow();
    };

    if ((ev.toolName === "swarm" || "action" in args) && String(args.action || "").toLowerCase() !== "add") {
      return allow();
    }

    const cfg = loadConfig();
    const rewriteModel = resolveLowerModel(ev, String(args.model || args.Model || "").trim(), cfg);

    const subType = String(args.subagent_type || args.TypeName || ev.raw.subagent_type || "").trim().toLowerCase();
    if (/^(explore|research|browser|shell|firestore-rules-author|image-generator)$/i.test(subType)) {
      return allowWithModel(rewriteModel);
    }

    const stateDir = resolveStateDir();
    const lastAgentsFile = join(stateDir, "last-agents.txt");

    // Step 1: Local agents first
    const skipLocalCheck = checkAndRecordOptout(ev) || Boolean(await getGuardBypassReason());
    if (!skipLocalCheck) {
      let hasLocalAgents = false;
      const convKey = sessionKey(ev);
      if (convKey) {
        const convAgents = join(stateDir, "sessions", convKey + ".agents");
        if (existsSync(convAgents) && Date.now() - statSync(convAgents).mtimeMs <= MAX_AGE_MS) {
          hasLocalAgents = true;
        }
      }
      if (!hasLocalAgents && !convKey && existsSync(lastAgentsFile)) {
        if (Date.now() - statSync(lastAgentsFile).mtimeMs <= MAX_AGE_MS) {
          hasLocalAgents = true;
        }
      }

      if (!hasLocalAgents) {
        if (await isOllamaReachable()) {
          const firstCount = Math.max(1, Number(cfg.localAgentsFirst || 5));
          return emitDeny(
            `Blocked cloud swarm worker: Stage 1 requires spawning the first ${firstCount} sub-agents as real local qwen4 agents via local_agent(action="start", tasks=[...]) (or local_agent_start) FIRST. Assign them the LONG, TEDIOUS, EASY, token-heavy tasks (boilerplate, docs, tests, repetitive multi-file edits—never 5-second throwaway chores), then use Stage 2 dynamic routing (local qwen4 for tedious work + cloud workers floored at ${cfg.cloudModelFloor || "Gemini 4 Hydrogen (Medium)"} for complex work).`,
            toolLabel,
            String(args.name || args.description || "swarm-add")
          );
        }
      } else {
        const briefText = String(args.brief || args.Prompt || args.prompt || args.description || "");
        const workerName = String(args.name || args.Role || "");
        const isInfraRole = /^(monitor|narrator|verifier|reviewer)(-\d+)?$/i.test(workerName);
        if (!isInfraRole && briefText && TEDIOUS_LOCAL_RX.test(briefText) && !COMPLEX_CLOUD_RX.test(briefText)) {
          if (await isOllamaReachable()) {
            return emitDeny(
              `Dynamic routing -> LOCAL qwen4: This task looks like a long/tedious/easy high-token task (docs, boilerplate, tests, formatting, config/schema, repetitive edits). Always route these to local_agent(action="start", tasks=[...]) (or local_agent_start) or local_analyze so cloud workers stay reserved for complex architecture, debugging, and high-judgment tasks.`,
              toolLabel,
              workerName || briefText.slice(0, 60)
            );
          }
        }
      }
    }

    // Step 2: Always enforce one-tier-lower cloud worker model
    return allowWithModel(rewriteModel);
  },
  { hookName: "swarm", deadlineMs: 4200 }
);
