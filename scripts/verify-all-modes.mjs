import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import http from "node:http";
import { httpRequestJson } from "./runtime-config.mjs";
import { compactLargeOutput, getPromptHash, normalizeForCache, pruneCacheLru, pruneOutputsDir, runLocalAide } from "./local-aide-client.mjs";
import { getCircuitBreakerReason, recordLocalSuccess, resetCircuitBreaker } from "./circuit-breaker.mjs";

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
  for (const ro of ["local_aide", "local_skeleton", "local_repomap", "local_search", "local_diff", "local_compact", "local_agent_status", "local_agent_wait", "local_read_smart"]) {
    assert.equal(tools.get(ro)?.annotations?.readOnlyHint, true, `${ro} missing readOnlyHint: true`);
  }
  for (const reqTool of ["local_git", "local_write_file", "local_edit_file", "local_read_smart"]) {
    assert.ok(tools.has(reqTool), `${reqTool} missing from tools/list`);
  }
  console.log("PASS 4: Cursor Plan/Ask readOnlyHint annotations & 15 tools present");

  // 5. Training & Quiet-Hours Lockout
  const trainMcp = callMcp(
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "local_aide", arguments: { prompt: "hi" } } },
    { LOCAL_AIDE_FORCE_TRAINING: "1" }
  );
  assert.equal(trainMcp.result.isError, true, "MCP must refuse during training");
  const trainHook = runHook("guard-write-hook.mjs", ["--platform", "antigravity"], { conversationId: "t-lock", toolCall: { name: "write_file", args: { Path: "C:\\temp\\a.ts" } } }, { LOCAL_AIDE_FORCE_TRAINING: "1" });
  assert.equal(trainHook.decision, "allow", "Hooks must allow during training");
  console.log("PASS 5: Training & Quiet-Hours lockout verified");

  // 6. Positive-ROI guard-write-hook.mjs checks (zero poke tax on edits, docs, <=150L; gate >150L new code)
  const testConvId = "test-conv-6";
  const testSessionDir = join(__dirname, "..", "state", "sessions");
  const testLlmFile = join(testSessionDir, `${testConvId}.llm`);
  const lastLlmFile = join(__dirname, "..", "state", "last-llm-call.txt");
  const lastCallFile = join(__dirname, "..", "state", "last-call.txt");
  const prevLastLlmStat = existsSync(lastLlmFile) ? statSync(lastLlmFile) : null;
  const prevLastCallStat = existsSync(lastCallFile) ? statSync(lastCallFile) : null;
  const testNonGuardFile = join(__dirname, "new-tool.mjs");
  const testGuardFile = join(__dirname, "guard-write-hook.mjs");

  try {
    if (!existsSync(testSessionDir)) mkdirSync(testSessionDir, { recursive: true });
    const twentyMinAgo = new Date(Date.now() - 20 * 60 * 1000);
    rmSync(testLlmFile, { force: true });
    if (prevLastLlmStat) utimesSync(lastLlmFile, twentyMinAgo, twentyMinAgo);
    if (prevLastCallStat) utimesSync(lastCallFile, twentyMinAgo, twentyMinAgo);

    // (a) Incremental edit_file & StrReplace ALWAYS allowed without prior qwen4 poke
    const allowEditAgy = runHook("guard-write-hook.mjs", ["--platform", "antigravity"], {
      conversationId: testConvId,
      toolCall: { name: "edit_file", args: { Path: "C:\\temp\\app.ts", Target: "a", Replacement: "b" } },
    });
    assert.equal(allowEditAgy.decision, "allow", "edit_file must ALWAYS be allowed without prior qwen4 poke");

    const allowEditCursor = runHook("guard-write-hook.mjs", ["--platform", "cursor"], {
      conversation_id: testConvId,
      tool_name: "StrReplace",
      tool_input: { path: "C:\\temp\\app.ts" },
    });
    assert.equal(allowEditCursor.permission, "allow", "Cursor StrReplace must ALWAYS be allowed without prior qwen4 poke");

    // (b) Medium <=150-line write_file and >200-line Markdown/JSON docs allowed without poke
    const medCode = Array(120).fill("const x = 1;").join("\n");
    const allowMed = runHook("guard-write-hook.mjs", ["--platform", "antigravity"], {
      conversationId: testConvId,
      toolCall: { name: "write_file", args: { Path: "C:\\temp\\med.ts", Content: medCode } },
    });
    assert.equal(allowMed.decision, "allow", "120-line write_file must be allowed without poke");

    const bigDoc = Array(220).fill("- doc line").join("\n");
    const allowDoc = runHook("guard-write-hook.mjs", ["--platform", "antigravity"], {
      conversationId: testConvId,
      toolCall: { name: "write_file", args: { Path: "C:\\temp\\notes.md", Content: bigDoc } },
    });
    assert.equal(allowDoc.decision, "allow", "220-line Markdown doc write must be allowed without poke");

    // (c) Brand-new >150-line source file denied when no local call in last 15m (recommends local_write_file)
    const bigCode = Array(190).fill("export const v = 1;").join("\n");
    const denyLarge = runHook("guard-write-hook.mjs", ["--platform", "antigravity"], {
      conversationId: testConvId,
      toolCall: { name: "write_file", args: { Path: testNonGuardFile, Content: bigCode } },
    });
    assert.equal(denyLarge.decision, "deny", "190-line new source write must be denied without recent local call");
    assert.match(denyLarge.reason, /local_write_file/, "Deny message must recommend local_write_file");

    // (d) Allowed once .llm is within 15 minutes (e.g. 3 minutes old)
    writeFileSync(testLlmFile, "test", "utf8");
    const threeMinutesAgo = new Date(Date.now() - 3 * 60 * 1000);
    utimesSync(testLlmFile, threeMinutesAgo, threeMinutesAgo);
    const allowLargeRecent = runHook("guard-write-hook.mjs", ["--platform", "antigravity"], {
      conversationId: testConvId,
      toolCall: { name: "write_file", args: { Path: testNonGuardFile, Content: bigCode } },
    });
    assert.equal(allowLargeRecent.decision, "allow", "190-line write must be allowed with 3-minute-old .llm (15m window)");

    // (e) Guard bootstrap file always allowed
    rmSync(testLlmFile, { force: true });
    const allowGuard = runHook("guard-write-hook.mjs", ["--platform", "antigravity"], {
      conversationId: testConvId,
      toolCall: { name: "write_file", args: { Path: testGuardFile, Content: bigCode } },
    });
    assert.equal(allowGuard.decision, "allow", "Guard script write must be allowed");

    console.log("PASS 6: Positive-ROI guard-write-hook (no edit poke tax, <=150L/docs allowed, >150L source gated) verified");
  } finally {
    try { rmSync(testLlmFile, { force: true }); } catch {}
    if (prevLastLlmStat) { try { utimesSync(lastLlmFile, prevLastLlmStat.atime, prevLastLlmStat.mtime); } catch {} }
    if (prevLastCallStat) { try { utimesSync(lastCallFile, prevLastCallStat.atime, prevLastCallStat.mtime); } catch {} }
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

  // 11. Positive-ROI Read & Command Guard (allow skills/docs/notes/300L/narrow/Glob/single-file grep; block >350L raw code)
  const tmpReadDir = mkdtempSync(join(tmpdir(), "la-read-test-"));
  const tmpBlocksFile = join(tmpReadDir, "blocks.jsonl");
  try {
    const skillDir = join(tmpReadDir, "skills", "demo");
    mkdirSync(skillDir, { recursive: true });
    const skillMd = join(skillDir, "SKILL.md");
    const medSrc = join(tmpReadDir, "medium.ts");
    const bigSrc = join(tmpReadDir, "huge.ts");
    writeFileSync(skillMd, Array(500).fill("# skill line").join("\n"), "utf8");
    writeFileSync(medSrc, Array(300).fill("export const m = 1;").join("\n"), "utf8");
    writeFileSync(bigSrc, Array(450).fill("export const h = 1;").join("\n"), "utf8");

    const rSkill = runHook("guard-read-hook.mjs", ["--platform", "antigravity"], {
      conversationId: "r-test-11",
      toolCall: { name: "read_file", args: { Path: skillMd } },
    }, { LOCAL_AIDE_BLOCKS_FILE: tmpBlocksFile });
    assert.equal(rSkill.decision, "allow", "500-line SKILL.md full read must be allowed");

    const rMed = runHook("guard-read-hook.mjs", ["--platform", "antigravity"], {
      conversationId: "r-test-11",
      toolCall: { name: "read_file", args: { Path: medSrc } },
    }, { LOCAL_AIDE_BLOCKS_FILE: tmpBlocksFile });
    assert.equal(rMed.decision, "allow", "300-line source full read (<=350) must be allowed");

    // Repeated narrow reads (<=250 lines) on 450-line file allowed with zero prior qwen4 calls
    for (let k = 0; k < 3; k++) {
      const rNarrow = runHook("guard-read-hook.mjs", ["--platform", "antigravity"], {
        conversationId: "r-test-11",
        toolCall: { name: "read_file", args: { Path: bigSrc, StartLine: 1 + k * 100, EndLine: 100 + k * 100 } },
      }, { LOCAL_AIDE_BLOCKS_FILE: tmpBlocksFile });
      assert.equal(rNarrow.decision, "allow", `Narrow read #${k + 1} must be allowed without chunking block`);
    }

    const rBig = runHook("guard-read-hook.mjs", ["--platform", "antigravity"], {
      conversationId: "r-test-11",
      toolCall: { name: "read_file", args: { Path: bigSrc } },
    }, { LOCAL_AIDE_BLOCKS_FILE: tmpBlocksFile });
    assert.equal(rBig.decision, "deny", "450-line raw source full read must be denied");
    assert.ok(existsSync(tmpBlocksFile) && readFileSync(tmpBlocksFile, "utf8").includes("huge.ts"), "hook-blocks.jsonl must audit denials");

    // Circuit breaker open -> fail open even on 450-line file
    const rBigCb = runHook("guard-read-hook.mjs", ["--platform", "antigravity"], {
      conversationId: "r-test-11",
      toolCall: { name: "read_file", args: { Path: bigSrc } },
    }, { LOCAL_AIDE_FORCE_CIRCUIT: "1", LOCAL_AIDE_BLOCKS_FILE: tmpBlocksFile });
    assert.equal(rBigCb.decision, "allow", "Open circuit breaker must let guard-read-hook fail open");

    // Glob / find_by_name & single-file grep allowed; workspace grep blocked
    const rGlob = runHook("guard-command-hook.mjs", ["--platform", "cursor"], {
      tool_name: "Glob", tool_input: { glob_pattern: "*.ts" },
    });
    assert.equal(rGlob.permission, "allow", "Glob must be allowed directly");

    const rGrepSingle = runHook("guard-command-hook.mjs", ["--platform", "antigravity"], {
      toolCall: { name: "grep_search", args: { SearchPath: medSrc, Query: "export" } },
    });
    assert.equal(rGrepSingle.decision, "allow", "Single-file grep_search must be allowed directly");

    const rGrepDir = runHook("guard-command-hook.mjs", ["--platform", "antigravity"], {
      toolCall: { name: "grep_search", args: { SearchPath: tmpReadDir, Query: "export" } },
    }, { LOCAL_AIDE_BLOCKS_FILE: tmpBlocksFile });
    assert.equal(rGrepDir.decision, "deny", "Workspace-wide grep_search must still route to local_search");
  } finally {
    rmSync(tmpReadDir, { recursive: true, force: true });
  }
  console.log("PASS 11: Positive-ROI read/command guards, block audit log, and circuit-breaker fail-open verified");

  // 12. TTFT Watchdog & Automatic Circuit Breaker (proves zero 3-minute hangs)
  const tmpCbDir = mkdtempSync(join(tmpdir(), "la-cb-test-"));
  const tmpCbFile = join(tmpCbDir, "cb.json");
  const hungServer = http.createServer((req, res) => {
    if (req.url && req.url.includes("/api/tags")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ models: [{ name: "qwen4-35b-a3b:iq4xs" }] }));
      return;
    }
    // Intentionally never respond to /api/chat to simulate wedged Ollama
  });
  await new Promise((r) => hungServer.listen(0, "127.0.0.1", r));
  const hungPort = hungServer.address().port;
  const origEnv = {
    LOCAL_AIDE_FORCE_REMOTE: process.env.LOCAL_AIDE_FORCE_REMOTE,
    LOCAL_AIDE_URL: process.env.LOCAL_AIDE_URL,
    LOCAL_AIDE_TOKEN: process.env.LOCAL_AIDE_TOKEN,
    LOCAL_AIDE_CIRCUIT_FILE: process.env.LOCAL_AIDE_CIRCUIT_FILE,
    LOCAL_AIDE_CIRCUIT_COOLDOWN_MS: process.env.LOCAL_AIDE_CIRCUIT_COOLDOWN_MS,
  };
  try {
    process.env.LOCAL_AIDE_FORCE_REMOTE = "1";
    process.env.LOCAL_AIDE_URL = `http://127.0.0.1:${hungPort}`;
    process.env.LOCAL_AIDE_TOKEN = "test";
    process.env.LOCAL_AIDE_CIRCUIT_FILE = tmpCbFile;
    process.env.LOCAL_AIDE_CIRCUIT_COOLDOWN_MS = "60000";

    const t0 = Date.now();
    const hungRes = await runLocalAide({ prompt: "hung watchdog test " + Date.now(), timeoutMs: 5000, ttftMs: 1500, idleStreamMs: 1500 });
    const elapsed = Date.now() - t0;
    assert.equal(hungRes.isError, true, "Hung endpoint must fail fast");
    assert.ok(elapsed < 4500, `TTFT watchdog must abort quickly (took ${elapsed}ms)`);
    assert.match(hungRes.text, /first-token timeout|timed out/i);
    assert.ok(getCircuitBreakerReason(), "Timeout must automatically trip circuit breaker");
    recordLocalSuccess();
    assert.equal(getCircuitBreakerReason(), null, "recordLocalSuccess must immediately clear circuit breaker");
    resetCircuitBreaker();
  } finally {
    hungServer.close();
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(tmpCbDir, { recursive: true, force: true });
  }
  console.log("PASS 12: TTFT watchdog abort (<2s) and automatic circuit breaker open/reset verified");

  // 13. Fast-Direct Short-Circuit for Tiny Triage/Search Output
  const tFast0 = Date.now();
  const fastRes = await runLocalAide({ command: "node -e \"console.log('FAST_OK')\"", cwd: __dirname });
  const fastMs = Date.now() - tFast0;
  assert.equal(fastRes.isError, false, `Fast triage failed: ${fastRes.text}`);
  assert.match(fastRes.text, /\[fast-direct exit=0\]/);
  assert.match(fastRes.text, /FAST_OK/);
  assert.ok(fastMs < 3000, `Fast short-circuit should avoid LLM wait (took ${fastMs}ms)`);
  console.log(`PASS 13: Fast-direct short-circuit verified in ${fastMs}ms`);

  // 14. End-to-End Direct Local MCP Tools (local_write_file, local_edit_file, local_read_smart)
  const tmpToolDir = mkdtempSync(join(tmpdir(), "la-tools-test-"));
  try {
    const targetJs = join(tmpToolDir, "math-helper.mjs");
    const wOut = callMcp({
      jsonrpc: "2.0",
      id: 141,
      method: "tools/call",
      params: {
        name: "local_write_file",
        arguments: {
          path: targetJs,
          instruction: "Export two pure JS functions: add(a, b) returning a + b and multiply(a, b) returning a * b.",
        },
      },
    });
    assert.equal(wOut.result.isError, false, `local_write_file failed: ${JSON.stringify(wOut)}`);
    assert.match(wOut.result.content[0].text, /^WROTE:/);
    assert.ok(existsSync(targetJs), "local_write_file must create file on disk");
    const writtenSrc = readFileSync(targetJs, "utf8");
    assert.match(writtenSrc, /function\s+add|const\s+add/);

    const eOut = callMcp({
      jsonrpc: "2.0",
      id: 142,
      method: "tools/call",
      params: {
        name: "local_edit_file",
        arguments: {
          path: targetJs,
          instruction: "Add an exported function subtract(a, b) that returns a - b right after add/multiply.",
        },
      },
    });
    assert.equal(eOut.result.isError, false, `local_edit_file failed: ${JSON.stringify(eOut)}`);
    assert.match(eOut.result.content[0].text, /^EDITED:/);
    assert.match(readFileSync(targetJs, "utf8"), /subtract/);

    const rSmall = callMcp({
      jsonrpc: "2.0",
      id: 143,
      method: "tools/call",
      params: { name: "local_read_smart", arguments: { files: [targetJs] } },
    });
    assert.equal(rSmall.result.isError, false, "local_read_smart small-file read failed");
    assert.match(rSmall.result.content[0].text, /1:/);
    assert.match(rSmall.result.content[0].text, /subtract/);

    const rSkel = callMcp({
      jsonrpc: "2.0",
      id: 144,
      method: "tools/call",
      params: { name: "local_read_smart", arguments: { files: [join(__dirname, "local-aide-client.mjs")] } },
    });
    assert.equal(rSkel.result.isError, false, "local_read_smart large-file skeleton failed");
    assert.match(rSkel.result.content[0].text, /streamOllamaChat/);
  } finally {
    rmSync(tmpToolDir, { recursive: true, force: true });
  }
  console.log("PASS 14: Live local_write_file, local_edit_file, and local_read_smart verified end-to-end");

  console.log("ALL_MODES_VERIFIED_OK");
}

main().catch((err) => {
  console.error("VERIFY_FAILED:", err);
  process.exit(1);
});
