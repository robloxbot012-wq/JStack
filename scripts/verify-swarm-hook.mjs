import { execFileSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const node = process.execPath;
const hook = "C:\\Users\\Jaydon\\local-aide\\scripts\\guard-swarm-hook.mjs";
const tracker = "C:\\Users\\Jaydon\\local-aide\\scripts\\track-local-call.mjs";
const sessionsDir = "C:\\Users\\Jaydon\\local-aide\\state\\sessions";
const convId = `verify-swarm-${Date.now()}`;
const metaConvId = `${convId}-meta`;
const cursorConvId = `${convId}-cursor`;
const statusOnlyConvId = `${convId}-status`;
const tmpTranscript = join("C:\\Users\\Jaydon\\local-aide\\state", `${convId}-transcript.jsonl`);

function runHook(payload, extraArgs = []) {
  const out = execFileSync(node, [hook, ...extraArgs], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, LOCAL_AIDE_IGNORE_QUIET: "1" },
  }).trim();
  return JSON.parse(out);
}

function runTracker(payload) {
  execFileSync(node, [tracker], {
    input: JSON.stringify(payload),
    encoding: "utf8",
  });
}

function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    process.exit(1);
  }
}

try {
  // 1. Deny swarm add before local_agent(action="start") / local_agent_start
  const r1 = runHook({
    conversationId: convId,
    modelName: "Claude Opus 5.5 (High)",
    toolCall: { name: "swarm", args: { action: "add", name: "w1", brief: "do work" } },
    lastUserInput: "/swarm build it",
  });
  assert(
    r1.decision === "deny" && /local_agent\(action="start"/i.test(r1.reason || ""),
    `Test 1 expected deny mentioning local_agent(action="start"), got ${JSON.stringify(r1)}`
  );

  // 1b. Consolidated meta-tool local_agent(action="status") must NOT write .agents
  runTracker({
    conversationId: statusOnlyConvId,
    toolCall: { name: "mcp_migrated-settings_local-aide_local_agent", args: { action: "status" } },
  });
  assert(
    !existsSync(join(sessionsDir, `${statusOnlyConvId}.agents`)),
    "Test 1b local_agent(action='status') must NOT mark .agents"
  );

  // 1c. Consolidated meta-tool local_agent(action="start") writes .agents and unlocks Stage 1
  runTracker({
    conversationId: metaConvId,
    toolCall: { name: "mcp_migrated-settings_local-aide_local_agent", args: { action: "start", tasks: [{ prompt: "hi" }] } },
  });
  assert(
    existsSync(join(sessionsDir, `${metaConvId}.agents`)),
    "Test 1c local_agent(action='start') must write .agents"
  );
  const r1c = runHook({
    conversationId: metaConvId,
    modelName: "Claude Opus 5.5 (High)",
    toolCall: { name: "swarm", args: { action: "add", name: "arch-1", brief: "Investigate architecture race condition" } },
    lastUserInput: "/swarm build it",
  });
  assert(
    r1c.decision === "allow" && r1c.overwrite?.model === "Gemini 4 Carbon (High)",
    `Test 1c expected allow after consolidated local_agent(action='start'), got ${JSON.stringify(r1c)}`
  );

  // 1d. Cursor postToolUse local_agent(action="start") writes .agents cleanly
  runTracker({
    conversation_id: cursorConvId,
    tool_name: "local_agent",
    tool_input: { action: "start", tasks: [{ prompt: "hi" }] },
  });
  assert(
    existsSync(join(sessionsDir, `${cursorConvId}.agents`)),
    "Test 1d Cursor local_agent(action='start') must write .agents"
  );

  // Record legacy local_agent_start via track-local-call.mjs
  runTracker({
    conversationId: convId,
    toolCall: { name: "mcp_migrated-settings_local-aide_local_agent_start", args: {} },
  });

  // 2. Allow after legacy local_agent_start + Opus 5.5 High (no model) -> overwrite to Gemini 4 Carbon (High)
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

  // 7. Cursor Task preToolUse returns updated_input after local_agent(action="start")
  const r7 = runHook(
    {
      conversation_id: cursorConvId,
      model: "Gemini 4 Neon (High)",
      tool_input: { prompt: "Investigate architecture race condition", subagent_type: "generalPurpose" },
    },
    ["--platform", "cursor"]
  );
  assert(r7.permission === "allow" && r7.updated_input?.model === "Gemini 4 Neon (Medium)", `Test 7 unexpected: ${JSON.stringify(r7)}`);

  // 8. Cursor single explore subagent allowed even on fresh conv without Stage 1 local_agent start
  const r8 = runHook(
    {
      conversation_id: `${convId}-explore`,
      model: "Gemini 4 Neon (High)",
      tool_input: { prompt: "explore files", subagent_type: "explore" },
    },
    ["--platform", "cursor"]
  );
  assert(r8.permission === "allow", `Test 8 explore subagent unexpected: ${JSON.stringify(r8)}`);

  // 9. Stage 2 dynamic routing: tedious docs/unit-test brief denied on Cursor too (recommends local_agent)
  const r9 = runHook(
    {
      conversation_id: cursorConvId,
      model: "Gemini 4 Neon (High)",
      tool_input: { prompt: "Write unit tests and README documentation boilerplate", subagent_type: "generalPurpose" },
    },
    ["--platform", "cursor"]
  );
  assert(
    r9.permission === "deny" && /local_agent\(action="start"/i.test(r9.agent_message || ""),
    `Test 9 expected Stage 2 Cursor tedious deny mentioning local_agent, got ${JSON.stringify(r9)}`
  );

  console.log("All 12 swarm-hook tests passed (Antigravity + Cursor + consolidated local_agent tracker).");
  console.log("SWARM_HOOK_VERIFIED_OK");
} finally {
  rmSync(tmpTranscript, { force: true });
  for (const id of [convId, metaConvId, cursorConvId, statusOnlyConvId]) {
    for (const ext of [".agents", ".call", ".llm", ".swarm"]) {
      rmSync(join(sessionsDir, `${id}${ext}`), { force: true });
    }
  }
  rmSync(join("C:\\Users\\Jaydon\\local-aide\\state\\optout", `${convId}-opt.flag`), { force: true });
}
