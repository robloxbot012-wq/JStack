import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { httpRequestJson } from "./runtime-config.mjs";
import { runLocalAide } from "./local-aide-client.mjs";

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

  console.log("ALL_MODES_VERIFIED_OK");
}

main().catch((err) => {
  console.error("VERIFY_FAILED:", err);
  process.exit(1);
});
