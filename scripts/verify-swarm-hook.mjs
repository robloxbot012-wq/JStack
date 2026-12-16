import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const node = process.execPath;
const hook = "C:\\Users\\Jaydon\\local-aide\\scripts\\guard-swarm-hook.mjs";
const tracker = "C:\\Users\\Jaydon\\local-aide\\scripts\\track-local-call.mjs";
const sessionsDir = "C:\\Users\\Jaydon\\local-aide\\state\\sessions";
const convId = `verify-swarm-${Date.now()}`;
const tmpTranscript = join("C:\\Users\\Jaydon\\local-aide\\state", `${convId}-transcript.jsonl`);

function runHook(payload, extraArgs = []) {
  const out = execFileSync(node, [hook, ...extraArgs], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, LOCAL_AIDE_IGNORE_QUIET: "1" },
  }).trim();
  return JSON.parse(out);
}

function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    process.exit(1);
  }
}

try {
  // 1. Deny swarm add before local_agent_start
  const r1 = runHook({
    conversationId: convId,
    modelName: "Claude Opus 5.5 (High)",
    toolCall: { name: "swarm", args: { action: "add", name: "w1", brief: "do work" } },
    lastUserInput: "/swarm build it",
  });
  assert(r1.decision === "deny", `Test 1 expected deny, got ${JSON.stringify(r1)}`);

  // Record local_agent_start via track-local-call.mjs
  execFileSync(node, [tracker], {
    input: JSON.stringify({ conversationId: convId, toolCall: { name: "mcp_migrated-settings_local-aide_local_agent_start", args: {} } }),
    encoding: "utf8",
  });

  // 2. Allow after local_agent_start + Opus 5.5 High (no model) -> overwrite to Gemini 4 Carbon (High)
  const r2 = runHook({
    conversationId: convId,
    modelName: "Claude Opus 5.5 (High)",
    toolCall: { name: "swarm", args: { action: "add", name: "w1", brief: "do work" } },
    lastUserInput: "/swarm build it",
  });
  assert(r2.decision === "allow" && r2.overwrite?.model === "Gemini 4 Carbon (High)", `Test 2 unexpected: ${JSON.stringify(r2)}`);

  // 3. Orchestrator gemini-4-neon-medium + requested gemini-4-neon-high -> overwrite to Gemini 4 Hydrogen (High)
  const r3 = runHook({
    conversationId: convId,
    modelName: "gemini-4-neon-medium",
    toolCall: { name: "swarm", args: { action: "add", name: "w2", model: "gemini-4-neon-high", brief: "do work" } },
    lastUserInput: "/swarm build it",
  });
  assert(r3.decision === "allow" && r3.overwrite?.model === "Gemini 4 Hydrogen (High)", `Test 3 unexpected: ${JSON.stringify(r3)}`);

  // 4. Orchestrator gemini-4-neon-medium + requested Gemini 4 Hydrogen (Medium) -> already lower & at floor, no overwrite
  const r4 = runHook({
    conversationId: convId,
    modelName: "gemini-4-neon-medium",
    toolCall: { name: "swarm", args: { action: "add", name: "w3", model: "Gemini 4 Hydrogen (Medium)", brief: "do work" } },
    lastUserInput: "/swarm build it",
  });
  assert(r4.decision === "allow" && !r4.overwrite, `Test 4 unexpected: ${JSON.stringify(r4)}`);

  // 5. modelName: "auto" -> reads last "model" from transcriptPath
  writeFileSync(tmpTranscript, '{"type":"PLANNER_RESPONSE","model":"gemini-4-carbon-high"}\n', "utf8");
  const r5 = runHook({
    conversationId: convId,
    modelName: "auto",
    transcriptPath: tmpTranscript,
    toolCall: { name: "swarm", args: { action: "add", name: "w4", brief: "do work" } },
    lastUserInput: "/swarm build it",
  });
  assert(r5.decision === "allow" && r5.overwrite?.model === "Gemini 4 Carbon (Medium)", `Test 5 unexpected: ${JSON.stringify(r5)}`);

  // 6. /local-aide opt-out skips step 1 (fresh conv without local_agent_start) but STILL enforces step 2 tier-down!
  const optConv = `${convId}-opt`;
  const r6 = runHook({
    conversationId: optConv,
    modelName: "Gemini 4 Neon (High)",
    toolCall: { name: "swarm", args: { action: "add", name: "w5", brief: "do work" } },
    lastUserInput: "/local-aide /swarm build it",
  });
  assert(r6.decision === "allow" && r6.overwrite?.model === "Gemini 4 Neon (Medium)", `Test 6 unexpected: ${JSON.stringify(r6)}`);

  // 7. Cursor Task preToolUse returns updated_input
  const r7 = runHook(
    {
      conversation_id: convId,
      model: "Gemini 4 Neon (High)",
      tool_input: { prompt: "subtask", subagent_type: "generalPurpose" },
    },
    ["--platform", "cursor"]
  );
  assert(r7.permission === "allow" && r7.updated_input?.model === "Gemini 4 Neon (Medium)", `Test 7 unexpected: ${JSON.stringify(r7)}`);

  // 8. Cursor single explore subagent allowed even on fresh conv without Stage 1 local_agent_start
  const r8 = runHook(
    {
      conversation_id: `${convId}-explore`,
      model: "Gemini 4 Neon (High)",
      tool_input: { prompt: "explore files", subagent_type: "explore" },
    },
    ["--platform", "cursor"]
  );
  assert(r8.permission === "allow", `Test 8 explore subagent unexpected: ${JSON.stringify(r8)}`);

  console.log("All 8 swarm-hook tests passed.");
  console.log("SWARM_HOOK_VERIFIED_OK");
} finally {
  rmSync(tmpTranscript, { force: true });
  rmSync(join(sessionsDir, `${convId}.agents`), { force: true });
  rmSync(join(sessionsDir, `${convId}.call`), { force: true });
  rmSync(join("C:\\Users\\Jaydon\\local-aide\\state\\optout", `${convId}-opt.flag`), { force: true });
}
