#!/usr/bin/env node
/**
 * U6 verification probe for local-aide-mcp.mjs across all 4 hosts (antigravity, cursor, claude, codex).
 *
 * Checks:
 *   1. detectCallerPlatform() recognizes claude (CLAUDECODE, CLAUDE_PROJECT_DIR) and codex (CODEX_HOME, CODEX_THREAD_ID),
 *      plus LOCAL_AIDE_PLATFORM=claude|codex.
 *   2. For each host env, spawns local-aide-mcp.mjs over stdio, sends initialize, tools/list (checking startLine/endLine
 *      on local_analyze), local_analyze(mode="read_smart", startLine, endLine), and local_analyze(mode="prompt") against
 *      the REAL qwen4 engine. Prints "SKIPPED: engine offline" if unreachable — never fakes a response.
 *   3. Asserts a large local_execute(mode="run_triage") output (>2KB) is archived to <tempStateDir>/tool-cache/<sha12>.log
 *      and contains "[Compressed by local-aide:".
 *
 * Uses a temp LOCAL_AIDE_STATE_DIR so live state is never touched.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../scripts/lib/local-config.mjs";
import { detectCallerPlatform, isOllamaReachable } from "../local-aide/scripts/runtime-config.mjs";

const MCP_SCRIPT = join(REPO_ROOT, "local-aide", "scripts", "local-aide-mcp.mjs");
const tmpRoot = mkdtempSync(join(os.tmpdir(), "jstack-u6-probe-"));

function runMcpRpc(requests, env, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_SCRIPT], { env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error(`MCP timed out after ${timeoutMs}ms. stdout=${stdout.slice(0, 300)} stderr=${stderr.slice(0, 300)}`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const msgs = stdout
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      resolve({ code, msgs, stderr });
    });
    child.stdin.end(requests.map((r) => JSON.stringify(r)).join("\n") + "\n");
  });
}

function assertEnvDetection() {
  const saved = {};
  const keys = [
    "LOCAL_AIDE_PLATFORM", "LOCAL_AIDE_MCP_CLIENT",
    "ANTIGRAVITY_CONVERSATION_ID", "ANTIGRAVITY_AGENT", "ANTIGRAVITY_SESSION_ID", "ANTIGRAVITY_WORKSPACE", "AGY_CONVERSATION_ID", "AGY_AGENT_ID",
    "CURSOR_WORKSPACE", "CURSOR_TRACE_ID", "CURSOR_AGENT", "CURSOR_SESSION_ID", "CURSOR_VERSION", "TERM_PROGRAM", "VSCODE_GIT_ASKPASS_NODE", "VSCODE_IPC_HOOK_CLI",
    "CLAUDECODE", "CLAUDE_PROJECT_DIR", "CLAUDE_CODE_ENTRYPOINT",
    "CODEX_HOME", "CODEX_THREAD_ID", "CODEX_CI",
  ];
  for (const k of keys) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  try {
    process.env.LOCAL_AIDE_PLATFORM = "claude";
    assert.equal(detectCallerPlatform(), "claude");
    process.env.LOCAL_AIDE_PLATFORM = "codex";
    assert.equal(detectCallerPlatform(), "codex");
    delete process.env.LOCAL_AIDE_PLATFORM;

    process.env.CLAUDECODE = "1";
    assert.equal(detectCallerPlatform(), "claude");
    delete process.env.CLAUDECODE;

    process.env.CLAUDE_PROJECT_DIR = REPO_ROOT;
    assert.equal(detectCallerPlatform(), "claude");
    delete process.env.CLAUDE_PROJECT_DIR;

    process.env.CODEX_HOME = join(tmpRoot, "codex");
    assert.equal(detectCallerPlatform(), "codex");
    delete process.env.CODEX_HOME;

    process.env.CODEX_THREAD_ID = "thread-1";
    assert.equal(detectCallerPlatform(), "codex");
    delete process.env.CODEX_THREAD_ID;
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
  console.log("PASS  detectCallerPlatform env + LOCAL_AIDE_PLATFORM (claude, codex)");
}

try {
  assertEnvDetection();

  // Sample file for read_smart startLine/endLine test
  const sampleFile = join(tmpRoot, "range-sample.js");
  writeFileSync(
    sampleFile,
    Array.from({ length: 40 }, (_, i) => `export const lineNum${i + 1} = ${i + 1};`).join("\n") + "\n",
    "utf8"
  );

  // Clean inherited IDE env vars so each host spawns with only its own host env
  const baseEnv = { ...process.env };
  for (const k of [
    "LOCAL_AIDE_PLATFORM", "LOCAL_AIDE_MCP_CLIENT", "LOCAL_AIDE_OFFLINE", "LOCAL_AIDE_FORCE_CIRCUIT",
    "ANTIGRAVITY_CONVERSATION_ID", "ANTIGRAVITY_AGENT", "ANTIGRAVITY_SESSION_ID", "ANTIGRAVITY_WORKSPACE", "AGY_CONVERSATION_ID", "AGY_AGENT_ID",
    "WORKSPACE_FOLDER", "CURSOR_WORKSPACE", "CURSOR_TRACE_ID", "CURSOR_AGENT", "CURSOR_SESSION_ID", "CURSOR_VERSION",
    "CLAUDECODE", "CLAUDE_PROJECT_DIR", "CLAUDE_CODE_ENTRYPOINT",
    "CODEX_HOME", "CODEX_THREAD_ID", "CODEX_CI",
  ]) {
    delete baseEnv[k];
  }

  const engineReachable = await isOllamaReachable({ bypassCache: true });
  if (!engineReachable) {
    console.log("SKIPPED: engine offline (live qwen4 prompt checks skipped; running MCP handshake, read_smart range, and run_triage compression checks)");
  }

  const hostCases = [
    {
      id: "antigravity",
      clientName: "antigravity",
      env: { LOCAL_AIDE_PLATFORM: "antigravity", ANTIGRAVITY_SESSION_ID: "probe-ag-1", WORKSPACE_FOLDER: REPO_ROOT },
    },
    {
      id: "cursor",
      clientName: "cursor",
      env: { LOCAL_AIDE_PLATFORM: "cursor", CURSOR_WORKSPACE: REPO_ROOT, CURSOR_SESSION_ID: "probe-cu-1" },
    },
    {
      id: "claude",
      clientName: "claude-code",
      env: { LOCAL_AIDE_PLATFORM: "claude", CLAUDECODE: "1", CLAUDE_PROJECT_DIR: REPO_ROOT },
    },
    {
      id: "codex",
      clientName: "codex",
      env: { LOCAL_AIDE_PLATFORM: "codex", CODEX_HOME: join(tmpRoot, "codex-home"), CODEX_THREAD_ID: "probe-cx-1" },
    },
  ];

  for (const hc of hostCases) {
    const stateDir = join(tmpRoot, `state-${hc.id}`);
    const reqs = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: hc.clientName } } },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "local_analyze", arguments: { mode: "read_smart", files: [sampleFile], startLine: 5, endLine: 12 } },
      },
    ];
    if (engineReachable) {
      reqs.push({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "local_analyze",
          arguments: { mode: "prompt", prompt: `Reply with the single word OK for host ${hc.id}.` },
        },
      });
    }

    const { code, msgs } = await runMcpRpc(reqs, {
      ...baseEnv,
      ...hc.env,
      LOCAL_AIDE_STATE_DIR: stateDir,
      LOCAL_AIDE_IGNORE_QUIET: "1",
      LOCAL_AIDE_IGNORE_TRAINING: "1",
    });
    assert.equal(code, 0, `${hc.id}: MCP exited with ${code}`);

    const initResp = msgs.find((m) => m.id === 1);
    assert.equal(initResp?.result?.serverInfo?.name, "local-aide", `${hc.id}: initialize failed`);

    const listResp = msgs.find((m) => m.id === 2);
    const tools = listResp?.result?.tools || [];
    assert.deepEqual(tools.map((t) => t.name).sort(), ["local_agent", "local_analyze", "local_execute"]);
    const analyzeProps = tools.find((t) => t.name === "local_analyze")?.inputSchema?.properties || {};
    assert.ok(analyzeProps.startLine && analyzeProps.endLine, `${hc.id}: local_analyze schema missing startLine/endLine`);

    const rangeResp = msgs.find((m) => m.id === 3);
    assert.equal(rangeResp?.result?.isError, false, `${hc.id}: read_smart range error`);
    const rangeText = rangeResp.result.content[0].text;
    assert.match(rangeText, /lines 5-12 of 40/);
    assert.match(rangeText, /5: export const lineNum5 = 5;/);
    assert.match(rangeText, /12: export const lineNum12 = 12;/);
    assert.ok(!rangeText.includes("lineNum13"), `${hc.id}: range leaked line 13`);

    if (engineReachable) {
      const promptResp = msgs.find((m) => m.id === 4);
      const ans = String(promptResp?.result?.content?.[0]?.text || "").trim();
      if (promptResp?.result?.isError && /unreachable|disabled|offline/i.test(ans)) {
        console.log(`SKIPPED: engine offline (${hc.id}: ${ans})`);
      } else {
        assert.equal(promptResp?.result?.isError, false, `${hc.id}: local_analyze prompt error: ${ans}`);
        assert.ok(ans.length > 0, `${hc.id}: empty qwen4 reply`);
        console.log(`PASS  ${hc.id}: initialize + tools/list + read_smart[5..12] + live qwen4 prompt -> ${JSON.stringify(ans.slice(0, 80))}`);
      }
    } else {
      console.log(`PASS  ${hc.id}: initialize + tools/list + read_smart[5..12] (SKIPPED: engine offline)`);
    }
  }

  // Large run_triage MCP-side compression check (>2KB archived to tool-cache + [Compressed by local-aide: marker)
  const triageStateDir = join(tmpRoot, "state-triage");
  const bigCmd = `& "${process.execPath}" -e "for (let i = 1; i <= 300; i++) console.log('triage-row-' + i + ' ' + 'data-'.repeat(12));"`;
  const { code: triageCode, msgs: triageMsgs } = await runMcpRpc(
    [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "codex" } } },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "local_execute",
          arguments: { mode: "run_triage", command: bigCmd, cwd: REPO_ROOT, prompt: "Triage output" },
        },
      },
    ],
    {
      ...baseEnv,
      LOCAL_AIDE_PLATFORM: "codex",
      CODEX_HOME: join(tmpRoot, "codex-home"),
      CODEX_THREAD_ID: "probe-triage",
      LOCAL_AIDE_STATE_DIR: triageStateDir,
      LOCAL_AIDE_IGNORE_QUIET: "1",
      LOCAL_AIDE_IGNORE_TRAINING: "1",
      LOCAL_AIDE_FORCE_CIRCUIT: "1", // guarantees deterministic >2KB triage-direct output through MCP compression boundary
      LOCAL_AIDE_POST_COMPRESS_NO_LLM: "1",
    }
  );
  assert.equal(triageCode, 0);
  const triageResp = triageMsgs.find((m) => m.id === 2);
  assert.equal(triageResp?.result?.isError, false, `run_triage error: ${triageResp?.result?.content?.[0]?.text}`);
  const triageText = String(triageResp?.result?.content?.[0]?.text || "");
  assert.match(triageText, /\[Compressed by local-aide:/, `expected [Compressed by local-aide: marker, got:\n${triageText}`);
  const cacheDir = join(triageStateDir, "tool-cache");
  assert.ok(existsSync(cacheDir), "tool-cache directory was not created");
  const logs = readdirSync(cacheDir).filter((f) => f.endsWith(".log"));
  assert.ok(logs.length >= 1, "expected >=1 archive .log file in tool-cache");
  console.log(`PASS  MCP >2KB run_triage compression -> archived ${logs[0]} with [Compressed by local-aide:] marker`);
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
