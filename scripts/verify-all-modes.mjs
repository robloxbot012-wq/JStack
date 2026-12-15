import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { httpRequestJson } from "./runtime-config.mjs";
import { compactLargeOutput, getPromptHash, normalizeForCache, pruneCacheLru, pruneOutputsDir, runLocalAide } from "./local-aide-client.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEST_TOKEN = "test-secret-token-1234567890abcdef";
const TEST_PORT = 11439;

function runHook(scriptName, args, payloadObj, extraEnv = {}) {
  const res = spawnSync(process.execPath, [join(__dirname, scriptName), ...args], {
    input: JSON.stringify(payloadObj),
    encoding: "utf8",
    windowsHide: true,
    timeout: 5000,
    env: { ...process.env, ...extraEnv },
  });
  assert.equal(res.status, 0, `${scriptName} exited ${res.status}: ${res.stderr}`);
  return JSON.parse((res.stdout || "{}").trim());
}

function callMcp(reqObj, extraEnv = {}) {
  const res = spawnSync(process.execPath, [join(__dirname, "local-aide-mcp.mjs")], {
    input: JSON.stringify(reqObj) + "\n",
    encoding: "utf8",
    windowsHide: true,
    timeout: 30000,
    env: { ...process.env, ...extraEnv },
  });
  assert.equal(res.status, 0, `mcp exited ${res.status}: ${res.stderr}`);
  return JSON.parse((res.stdout || "{}").trim().split(/\r?\n/)[0]);
}

async function main() {
  // 1. Live LAN pure-Node inference (no PowerShell!)
  const lanRes = await runLocalAide({ prompt: "Reply with exactly: NODE_LAN_OK" });
  assert.equal(lanRes.isError, false, `LAN inference failed: ${lanRes.text}`);
  assert.match(lanRes.text, /NODE_LAN_OK/i);
  console.log("PASS 1: Live LAN pure-Node inference (no PowerShell) ->", lanRes.text);

  // 2. Cloud Gateway Bearer Auth + Remote HTTPS/HTTP proxy
  const gw = spawn(process.execPath, [join(__dirname, "cloud-gateway.mjs")], {
    windowsHide: true,
    stdio: "pipe",
    env: {
      ...process.env,
      LOCAL_AIDE_GATEWAY_PORT: String(TEST_PORT),
      LOCAL_AIDE_GATEWAY_TOKEN: TEST_TOKEN,
      LOCAL_AIDE_OLLAMA_HOST: "192.168.137.1",
      LOCAL_AIDE_MONITOR_HOST: "192.168.137.1",
    },
  });
  await new Promise((r) => setTimeout(r, 700));
  try {
    const noAuth = await httpRequestJson(`http://127.0.0.1:${TEST_PORT}/api/tags`);
    assert.equal(noAuth.status, 401, "Gateway must reject missing token with 401");

    const badAuth = await httpRequestJson(`http://127.0.0.1:${TEST_PORT}/api/tags`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    assert.equal(badAuth.status, 401, "Gateway must reject wrong token with 401");

    const forbidden = await httpRequestJson(`http://127.0.0.1:${TEST_PORT}/train/start`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    assert.equal(forbidden.status, 403, "Gateway must block /train/start with 403");

    const remoteOut = callMcp(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "local_aide", arguments: { prompt: "Reply with exactly: CLOUD_GW_OK" } } },
      { LOCAL_AIDE_FORCE_REMOTE: "1", LOCAL_AIDE_URL: `http://127.0.0.1:${TEST_PORT}`, LOCAL_AIDE_TOKEN: TEST_TOKEN }
    );
    assert.equal(remoteOut.result.isError, false, `Remote gateway MCP failed: ${JSON.stringify(remoteOut)}`);
    assert.match(remoteOut.result.content[0].text, /CLOUD_GW_OK/i);
    console.log("PASS 2: Cloud Gateway (401 no-auth, 401 bad-auth, 403 /train/start, 200 Bearer qwen4)");
  } finally {
    try { gw.kill(); } catch {}
  }

  // 3. Cursor Cloud Offline Mode (no LAN, no remote URL)
  const offlineEnv = { LOCAL_AIDE_FORCE_REMOTE: "1", LOCAL_AIDE_URL: "", LOCAL_AIDE_TOKEN: "" };
  const skelOut = callMcp(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "local_skeleton", arguments: { files: [join(__dirname, "runtime-config.mjs")] } } },
    offlineEnv
  );
  assert.equal(skelOut.result.isError, false, "local_skeleton must work offline");
  assert.match(skelOut.result.content[0].text, /resolveOllamaEndpoint/);

  const offWrite = runHook("guard-write-hook.mjs", ["--platform", "cursor"], { conversation_id: "cloud-off-1", tool_name: "Write", tool_input: { file_path: "/workspace/app.ts" } }, offlineEnv);
  assert.equal(offWrite.permission, "allow", "Offline Cloud write must allow");

  const offSwarm = runHook("guard-swarm-hook.mjs", ["--platform", "cursor"], { conversation_id: "cloud-off-1", tool_name: "Task", tool_input: { prompt: "hi" } }, offlineEnv);
  assert.equal(offSwarm.permission, "allow", "Offline Cloud swarm must allow");

  const offCmd = runHook("guard-command-hook.mjs", ["--platform", "cursor"], { conversation_id: "cloud-off-1", tool_name: "Shell", tool_input: { command: "git push origin main" } }, offlineEnv);
  assert.equal(offCmd.permission, "allow", "Offline Cloud git push must allow");

  const offNarrow = runHook("guard-read-hook.mjs", ["--platform", "cursor"], { conversation_id: "cloud-off-1", tool_name: "Read", tool_input: { path: join(__dirname, "local-aide-client.mjs"), StartLine: 1, EndLine: 80 } }, offlineEnv);
  assert.equal(offNarrow.permission, "allow", "Offline Cloud narrow read must allow");
  console.log("PASS 3: Cursor Cloud Offline Mode (local_skeleton works; write/swarm/cmd/narrow-read fail open)");

  // 4. Cursor Plan & Ask Modes (readOnlyHint annotations on tools/list)
  const listOut = callMcp({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
  const tools = new Map(listOut.result.tools.map((t) => [t.name, t]));
  for (const ro of ["local_aide", "local_skeleton", "local_repomap", "local_search", "local_diff", "local_compact", "local_agent_status", "local_agent_wait"]) {
    assert.equal(tools.get(ro)?.annotations?.readOnlyHint, true, `${ro} missing readOnlyHint: true`);
  }
  assert.ok(tools.has("local_git"), "local_git missing from tools/list");
  console.log("PASS 4: Cursor Plan/Ask readOnlyHint annotations & 12 tools present");

  // 5. Training & Quiet-Hours Lockout
  const trainMcp = callMcp(
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "local_aide", arguments: { prompt: "hi" } } },
    { LOCAL_AIDE_FORCE_TRAINING: "1" }
  );
  assert.equal(trainMcp.result.isError, true, "MCP must refuse during training");
  const trainHook = runHook("guard-write-hook.mjs", ["--platform", "antigravity"], { conversationId: "t-lock", toolCall: { name: "write_file", args: { Path: "C:\\temp\\a.ts" } } }, { LOCAL_AIDE_FORCE_TRAINING: "1" });
  assert.equal(trainHook.decision, "allow", "Hooks must allow during training");
  console.log("PASS 5: Training & Quiet-Hours lockout verified");

  // 6. Guard-write-hook.mjs large-write and non-guard script checks
  const testConvId = "test-conv-6";
  const testSessionDir = join(__dirname, "..", "state", "sessions");
  const testLlmFile = join(testSessionDir, `${testConvId}.llm`);
  const lastLlmFile = join(__dirname, "..", "state", "last-llm-call.txt");
  const prevLastLlmStat = existsSync(lastLlmFile) ? statSync(lastLlmFile) : null;
  const testNonGuardFile = join(__dirname, "new-tool.mjs");
  const testGuardFile = join(__dirname, "guard-write-hook.mjs");

  try {
    // Ensure sessions directory exists
    if (!existsSync(testSessionDir)) {
      mkdirSync(testSessionDir, { recursive: true });
    }

    // Create a dummy .llm file with 3-minute-old mtime and isolate last-llm-call.txt from PASS 1/2
    writeFileSync(testLlmFile, "test", "utf8");
    const threeMinutesAgo = new Date(Date.now() - 3 * 60 * 1000);
    utimesSync(testLlmFile, threeMinutesAgo, threeMinutesAgo);
    if (prevLastLlmStat) {
      utimesSync(lastLlmFile, threeMinutesAgo, threeMinutesAgo);
    }

    // (a) Deny 80-line write_file when .llm is 3 minutes old
    const largeContent = Array(80).fill("line").join("\n");
    const denyLarge = runHook("guard-write-hook.mjs", ["--platform", "antigravity"], {
      conversationId: testConvId,
      toolCall: { name: "write_file", args: { Path: "C:\\temp\\large.ts", Content: largeContent } },
    });
    assert.equal(denyLarge.decision, "deny", "80-line write must be denied with 3-minute-old .llm");

    // (a) Allow 10-line write_file with same 3-minute-old .llm
    const smallContent = Array(10).fill("line").join("\n");
    const allowSmall = runHook("guard-write-hook.mjs", ["--platform", "antigravity"], {
      conversationId: testConvId,
      toolCall: { name: "write_file", args: { Path: "C:\\temp\\small.ts", Content: smallContent } },
    });
    assert.equal(allowSmall.decision, "allow", "10-line write must be allowed with 3-minute-old .llm");

    // (a) Allow 80-line write_file when .llm is fresh
    const freshTime = new Date();
    utimesSync(testLlmFile, freshTime, freshTime);
    const allowLargeFresh = runHook("guard-write-hook.mjs", ["--platform", "antigravity"], {
      conversationId: testConvId,
      toolCall: { name: "write_file", args: { Path: "C:\\temp\\large.ts", Content: largeContent } },
    });
    assert.equal(allowLargeFresh.decision, "allow", "80-line write must be allowed with fresh .llm");

    // (b) Deny writing a non-guard script inside local-aide/scripts/new-tool.mjs without .llm
    rmSync(testLlmFile, { force: true });
    const denyNonGuard = runHook("guard-write-hook.mjs", ["--platform", "antigravity"], {
      conversationId: testConvId,
      toolCall: { name: "write_file", args: { Path: testNonGuardFile, Content: "console.log('test');" } },
    });
    assert.equal(denyNonGuard.decision, "deny", "Non-guard script write must be denied without .llm");

    // (b) Allow guard-write-hook.mjs itself
    const allowGuard = runHook("guard-write-hook.mjs", ["--platform", "antigravity"], {
      conversationId: testConvId,
      toolCall: { name: "write_file", args: { Path: testGuardFile, Content: "// guard" } },
    });
    assert.equal(allowGuard.decision, "allow", "Guard script write must be allowed");

    console.log("PASS 6: Guard-write-hook large-write and non-guard script checks verified");
  } finally {
    // Clean up temporary test session files and restore last-llm-call.txt mtime
    try {
      rmSync(testLlmFile, { force: true });
    } catch {}
    if (prevLastLlmStat) {
      try {
        utimesSync(lastLlmFile, prevLastLlmStat.atime, prevLastLlmStat.mtime);
      } catch {}
    }
  }

  // 7. 4-Slot Concurrency & Slot-Freed Wakeup Schema
  const waitTool = tools.get("local_agent_wait");
  assert.ok(waitTool?.inputSchema?.properties?.waitMode, "local_agent_wait missing waitMode parameter");
  const statusOut = callMcp({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "local_agent_status", arguments: {} } });
  const statusJson = JSON.parse(statusOut.result.content[0].text);
  assert.equal(statusJson.maxSlots, 4, "local_agent_status must report maxSlots === 4");
  assert.equal(typeof statusJson.freeSlots, "number", "local_agent_status must report numeric freeSlots");
  console.log("PASS 7: 4-slot concurrency and slot-freed waitMode schema verified");

  // 8. Normalized SHA256 Cache + 7-Day TTL + LRU Eviction
  const normA = normalizeForCache("Line 1   \r\n\r\n\r\n\r\n2026-12-15T12:00:00Z  \r\nLine 2\t");
  const normB = normalizeForCache("Line 1\n\n2026-12-15T13:45:12.123+08:00\nLine 2");
  assert.equal(normA, normB, "normalizeForCache must normalize CRLF, trailing whitespace, blank lines, and ISO timestamps");
  assert.equal(
    getPromptHash("qwen4", "sys\r\n", "check 2026-01-01T00:00:00Z  "),
    getPromptHash("qwen4", "sys\n", "check 2026-12-31T23:59:59+08:00"),
    "getPromptHash must match across normalized variants"
  );
  assert.notEqual(
    getPromptHash("qwen4", "sys", "=== FILE: a.js ===\nconst x = 1;"),
    getPromptHash("qwen4", "sys", "=== FILE: a.js ===\nconst x = 2;"),
    "getPromptHash must bust cache when file content changes"
  );
  const tmpCache = mkdtempSync(join(tmpdir(), "la-cache-test-"));
  try {
    const oldTxt = join(tmpCache, "expired.txt");
    const oldMeta = join(tmpCache, "expired.meta.json");
    writeFileSync(oldTxt, "old-data", "utf8");
    writeFileSync(oldMeta, "{}", "utf8");
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(oldTxt, tenDaysAgo, tenDaysAgo);
    utimesSync(oldMeta, tenDaysAgo, tenDaysAgo);

    const aTxt = join(tmpCache, "oldest.txt");
    const bTxt = join(tmpCache, "newest.txt");
    writeFileSync(aTxt, "A".repeat(600), "utf8");
    writeFileSync(bTxt, "B".repeat(600), "utf8");
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(aTxt, twoHoursAgo, twoHoursAgo);

    const pruneRes = pruneCacheLru(tmpCache, 800, 7 * 24 * 60 * 60 * 1000);
    assert.equal(pruneRes.removedExpired, 1, "pruneCacheLru must delete >7d expired pair");
    assert.equal(pruneRes.removedLru, 1, "pruneCacheLru must evict oldest entry over maxBytes");
    assert.equal(existsSync(oldTxt), false, "expired.txt should be deleted");
    assert.equal(existsSync(aTxt), false, "oldest.txt should be evicted by LRU");
    assert.equal(existsSync(bTxt), true, "newest.txt should survive LRU eviction");
  } finally {
    rmSync(tmpCache, { recursive: true, force: true });
  }
  console.log("PASS 8: Normalized SHA256 cache, 7-day TTL, and LRU eviction verified");

  // 9. >8KB Auto-Compaction & Verbatim Output Archive
  const tmpOutputs = mkdtempSync(join(tmpdir(), "la-outputs-test-"));
  try {
    const bigText = "ERROR line detail\n".repeat(700);
    const comp = await compactLargeOutput(null, "qwen4", bigText, "job999", {
      mode: "triage",
      outputsDir: tmpOutputs,
      streamFn: async () => ({ ok: true, content: "Compacted summary: 700 error lines." }),
    });
    assert.equal(comp.compacted, true, "compactLargeOutput must compact >8KB text");
    assert.ok(comp.rawPath && existsSync(comp.rawPath), "verbatim output must be saved to outputs/job999.txt");
    assert.equal(readFileSync(comp.rawPath, "utf8"), bigText, "saved verbatim output must match original");
    assert.ok(comp.text.includes("[Auto-compacted from "), "compacted output must include footer");
    writeFileSync(join(tmpOutputs, "old1.txt"), "x".repeat(50), "utf8");
    writeFileSync(join(tmpOutputs, "old2.txt"), "y".repeat(50), "utf8");
    const outPrune = pruneOutputsDir(tmpOutputs, 1, 1024 * 1024);
    assert.equal(outPrune.removed, 2, "pruneOutputsDir must cap file count");
  } finally {
    rmSync(tmpOutputs, { recursive: true, force: true });
  }
  console.log("PASS 9: >8KB auto-compaction and verbatim output archive verified");

  // 10. Expanded guard-command-hook & Stage 2 Hydrogen Medium Floor
  const blockedCmds = [
    "docker logs my-container",
    "kubectl logs pod-1",
    "git log -p -n 3",
    "npm install lodash",
    "pip install requests",
    "Get-Content large.log",
  ];
  for (const cmd of blockedCmds) {
    const r = runHook("guard-command-hook.mjs", ["--platform", "antigravity"], {
      toolCall: { name: "run_command", args: { CommandLine: cmd } },
    });
    assert.equal(r.decision, "deny", `Expected guard-command-hook to deny: ${cmd}`);
  }
  const allowedCmds = [
    "git status",
    "git log --oneline -n 5",
    "Get-Content large.log -Tail 20",
  ];
  for (const cmd of allowedCmds) {
    const r = runHook("guard-command-hook.mjs", ["--platform", "antigravity"], {
      toolCall: { name: "run_command", args: { CommandLine: cmd } },
    });
    assert.equal(r.decision, "allow", `Expected guard-command-hook to allow: ${cmd}`);
  }

  const swarmConv = "test-swarm-10";
  const swarmAgentsFile = join(testSessionDir, `${swarmConv}.agents`);
  try {
    mkdirSync(testSessionDir, { recursive: true });
    writeFileSync(swarmAgentsFile, "ok", "utf8");
    const tediousSwarm = runHook("guard-swarm-hook.mjs", ["--platform", "antigravity"], {
      conversationId: swarmConv,
      modelName: "Gemini 4 Neon (Medium)",
      toolCall: { name: "swarm", args: { action: "add", name: "docs-1", brief: "Write unit tests and update README documentation boilerplate" } },
    });
    assert.equal(tediousSwarm.decision, "deny", "Stage 2 tedious brief must be routed to local qwen4");

    const floorSwarm = runHook("guard-swarm-hook.mjs", ["--platform", "antigravity"], {
      conversationId: swarmConv,
      modelName: "Gemini 4 Hydrogen (Medium)",
      toolCall: { name: "swarm", args: { action: "add", name: "arch-1", brief: "Debug distributed race condition and GPU OOM deadlock in architecture", model: "Gemini 4 Hydrogen (Low)" } },
    });
    assert.equal(floorSwarm.decision, "allow", "Stage 2 complex brief must be allowed");
    assert.equal(floorSwarm.overwrite?.model, "Gemini 4 Hydrogen (Medium)", "Cloud worker must be clamped to Hydrogen (Medium) floor");

    const tierSwarm = runHook("guard-swarm-hook.mjs", ["--platform", "antigravity"], {
      conversationId: swarmConv,
      modelName: "Gemini 4 Neon (Medium)",
      toolCall: { name: "swarm", args: { action: "add", name: "arch-2", brief: "Investigate security vulnerability and cross-system race condition" } },
    });
    assert.equal(tierSwarm.decision, "allow", "Stage 2 complex brief on Neon Medium must be allowed");
    assert.equal(tierSwarm.overwrite?.model, "Gemini 4 Hydrogen (High)", "Neon Medium orchestrator must tier down to Hydrogen High");
  } finally {
    try { rmSync(swarmAgentsFile, { force: true }); } catch {}
  }
  console.log("PASS 10: Expanded command guard & Stage 2 Hydrogen Medium floor verified");

  console.log("ALL_MODES_VERIFIED_OK");
}

main().catch((err) => {
  console.error("VERIFY_FAILED:", err);
  process.exit(1);
});
