#!/usr/bin/env node
/**
 * verify-hardening.mjs — offline unit tests for all audit fixes & new capabilities:
 *   1. patch-utils.mjs: CRLF offset integrity + zero \r\r\n injection + unique matching
 *   2. runtime-config.mjs: isPidAlive(EPERM => true), writeFileAtomic, parallel probe
 *   3. local-aide-client.mjs: open circuit breaker enforcement + triage-direct fallback
 *   4. local-aide-mcp.mjs: readOnlyHint rejection of autoFix=true on local_analyze
 *   5. local-agent-runner.mjs: symlink escape blocking + PowerShell/Node eval sandbox + unique edit
 *   6. guard-command-hook.mjs: POSIX vs Windows rewrite + quoted semicolon preservation
 *   7. install-config.mjs: BOM-free idempotent twice-run merge preserving third-party hooks/MCP
 *   8. sync-to-nas.mjs + verify-mirror.mjs: SHA-256 parity + drift + prune detection on temp target
 *   9. doctor.mjs: --offline --json schema & deterministic checks
 */

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");

process.env.LOCAL_AIDE_TEST = "1";
process.env.LOCAL_AIDE_IGNORE_QUIET = "1";

const { applyTextPatches } = await import("./patch-utils.mjs");
const { isPidAlive, writeFileAtomic } = await import("./runtime-config.mjs");
const { runLocalAide } = await import("./local-aide-client.mjs");
const { executeTool, resolveInsideWorkspace, validateCommand } = await import("./local-agent-runner.mjs");
const { rewriteCommandWithCap } = await import("./guard-command-hook.mjs");
const { configureAntigravity, configureCursor } = await import("./install-config.mjs");
const { syncMirror } = await import("./sync-to-nas.mjs");
const { verifyMirror } = await import("../monitor/verify-mirror.mjs");
const { runDoctor } = await import("./doctor.mjs");

let passed = 0;
let failed = 0;

function check(cond, msg) {
  if (cond) {
    passed++;
    console.log("PASS:", msg);
  } else {
    failed++;
    console.error("FAIL:", msg);
  }
}

const tmp = mkdtempSync(join(tmpdir(), "la-hardening-"));

try {
  // ── 1. patch-utils CRLF integrity ──
  const crlfOrig = "line1\r\nline2\r\nconst a = 1;\r\nconst b = 2;\r\nline5\r\n";
  const p1 = applyTextPatches(crlfOrig, [
    { target: "const a = 1;\nconst b = 2;", replacement: "const a = 10;\nconst b = 20;" },
  ]);
  check(p1.ok === true, "patch-utils applies LF target onto CRLF file");
  check(!p1.content.includes("\r\r\n"), "patch-utils never injects double \\r\\r\\n");
  check(p1.content === "line1\r\nline2\r\nconst a = 10;\r\nconst b = 20;\r\nline5\r\n", "patch-utils preserves exact CRLF offsets and content");

  const dup = applyTextPatches("foo\nbar\nfoo\n", [{ target: "foo", replacement: "baz" }], { requireUnique: true });
  check(dup.ok === false && /multiple times/i.test(dup.errors[0] || ""), "patch-utils requireUnique rejects ambiguous targets");

  // ── 2. writeFileAtomic & isPidAlive ──
  const atomPath = join(tmp, "sub", "atomic.json");
  writeFileAtomic(atomPath, '{"ok":true}\n');
  check(readFileSync(atomPath, "utf8") === '{"ok":true}\n', "writeFileAtomic creates parent dirs and writes verbatim");
  check(isPidAlive(process.pid) === true, "isPidAlive detects current live process");
  check(isPidAlive(0) === false && isPidAlive(-5) === false, "isPidAlive rejects invalid PIDs");

  // ── 3. Circuit breaker enforcement inside runLocalAide ──
  process.env.LOCAL_AIDE_FORCE_CIRCUIT = "1";
  const cbBlocked = await runLocalAide({ prompt: "breaker-check-prompt" });
  check(cbBlocked.isError === true && /circuit-breaker open/i.test(cbBlocked.text), "runLocalAide fails fast when circuit breaker is open");
  const cbTriage = await runLocalAide({
    command: `"${process.execPath}" -e "console.log('triage-ok-output\\n' + 'line-data-'.repeat(400))"`,
    cwd: tmp,
    prompt: "summarize",
  });
  check(cbTriage.isError === false && cbTriage.text.includes("triage-ok-output") && cbTriage.text.includes("triage-direct"), "triage mode falls back to deterministic output when breaker is open");
  delete process.env.LOCAL_AIDE_FORCE_CIRCUIT;

  // ── 4. MCP local_analyze readOnlyHint enforcement ──
  const mcpState = join(tmp, "mcp-state");
  const mcpOut = execFileSync(process.execPath, [join(__dirname, "local-aide-mcp.mjs")], {
    input: [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "local_analyze", arguments: { mode: "code_review", repoDir: ROOT_DIR, autoFix: true } },
      }),
    ].join("\n") + "\n",
    encoding: "utf8",
    env: { ...process.env, LOCAL_AIDE_TEST: "1", LOCAL_AIDE_STATE_DIR: mcpState, LOCAL_AIDE_IGNORE_QUIET: "1" },
  });
  const mcpRes = mcpOut.trim().split(/\r?\n/).map((l) => JSON.parse(l))[1];
  check(mcpRes?.result?.isError === true && /read-only/i.test(mcpRes?.result?.content?.[0]?.text || ""), "local_analyze refuses autoFix=true per readOnlyHint");

  // ── 5. local-agent-runner sandbox & unique edit ──
  const allow = ["node", "powershell -NoProfile -Command", "pwsh"];
  check(validateCommand("powershell -NoProfile -Command \"iex 'calc'\"", allow).ok === false, "validateCommand blocks PS iex");
  check(validateCommand("powershell -NoProfile -Command \"[IO.File]::Delete('x')\"", allow).ok === false, "validateCommand blocks PS [IO.File]");
  check(validateCommand("powershell -NoProfile -Command \"Re`move-Item x\"", allow).ok === false, "validateCommand blocks PS backtick obfuscation");
  check(validateCommand("node -e \"require('fs').unlinkSync('x')\"", allow).ok === false, "validateCommand blocks node -e fs deletion");
  check(validateCommand("node -p \"2 + 2\"", allow).ok === true, "validateCommand keeps safe node -p allowed");

  const editWs = join(tmp, "agent-ws");
  mkdirSync(editWs, { recursive: true });
  writeFileSync(join(editWs, "dup.txt"), "alpha\nbeta\nalpha\n", "utf8");
  const editRes = executeTool("edit_file", { path: "dup.txt", target: "alpha", replacement: "gamma" }, {
    workspace: editWs,
    owns: ["dup.txt"],
    allowList: allow,
    filesChanged: [],
  });
  check(editRes.startsWith("Error:") && /multiple times/i.test(editRes), "agent edit_file refuses ambiguous multi-match target");

  // Symlink escape check (skip gracefully on Windows without symlink privileges)
  const outsideFile = join(tmp, "outside-secret.txt");
  writeFileSync(outsideFile, "secret", "utf8");
  const linkPath = join(editWs, "escape-link.txt");
  let symlinkCreated = false;
  try {
    symlinkSync(outsideFile, linkPath);
    symlinkCreated = true;
  } catch {}
  if (symlinkCreated) {
    let escaped = false;
    try {
      resolveInsideWorkspace(editWs, "escape-link.txt");
      escaped = true;
    } catch {}
    check(!escaped, "resolveInsideWorkspace blocks symlink escaping workspace");
  } else {
    console.log("SKIP: symlink creation requires elevated/developer privileges on this host");
  }

  // ── 6. guard-command-hook POSIX vs Windows & quoted semicolon ──
  const winCap = rewriteCommandWithCap('cat "a;b.log"', "win32");
  check(winCap?.rewritten === 'cat "a;b.log" | Select-Object -Last 60', "Windows rewrite preserves quoted semicolon");
  const posixCap = rewriteCommandWithCap('cat "a;b.log"', "linux");
  check(posixCap?.rewritten === 'cat "a;b.log" | tail -n 60', "POSIX rewrite uses tail -n 60 and preserves quoted semicolon");
  check(rewriteCommandWithCap("type node", "linux") === null, "POSIX leaves shell builtin `type` untouched");

  // ── 7. install-config.mjs BOM-free idempotent merge preserving third-party entries ──
  const fakeHome = join(tmp, "home");
  const fakeCursor = join(fakeHome, ".cursor");
  const fakeAgy = join(fakeHome, ".gemini", "config", "plugins", "migrated-settings");
  mkdirSync(fakeCursor, { recursive: true });
  mkdirSync(fakeAgy, { recursive: true });
  const customHookPath = join(tmp, "hook-cursor.mjs");
  writeFileSync(customHookPath, "// third-party hook\n", "utf8");
  writeFileSync(
    join(fakeCursor, "hooks.json"),
    JSON.stringify({
      version: 1,
      hooks: {
        beforeSubmitPrompt: [{ command: `node "${customHookPath.replace(/\\/g, "/")}"`, timeout: 5 }],
      },
    }, null, 2),
    "utf8"
  );
  writeFileSync(
    join(fakeCursor, "mcp.json"),
    JSON.stringify({ mcpServers: { "other-mcp": { command: "python", args: ["srv.py"] } } }, null, 2),
    "utf8"
  );
  configureCursor({ rootDir: ROOT_DIR, nodeExe: process.execPath, cursorDir: fakeCursor });
  configureCursor({ rootDir: ROOT_DIR, nodeExe: process.execPath, cursorDir: fakeCursor }); // idempotent 2nd run
  configureAntigravity({ rootDir: ROOT_DIR, nodeExe: process.execPath, agyDir: fakeAgy });
  configureAntigravity({ rootDir: ROOT_DIR, nodeExe: process.execPath, agyDir: fakeAgy });

  const cHooksBuf = readFileSync(join(fakeCursor, "hooks.json"));
  check(!(cHooksBuf[0] === 0xef && cHooksBuf[1] === 0xbb && cHooksBuf[2] === 0xbf), "install-config writes BOM-free Cursor hooks.json");
  const cHooks = JSON.parse(cHooksBuf.toString("utf8"));
  const bsp = cHooks.hooks.beforeSubmitPrompt || [];
  check(bsp.some((h) => /hook-cursor\.mjs/.test(h.command)), "install-config preserves third-party hook-cursor.mjs");
  check(bsp.length === 2, `install-config is idempotent on repeat run (beforeSubmitPrompt length=${bsp.length})`);
  const cMcp = JSON.parse(readFileSync(join(fakeCursor, "mcp.json"), "utf8"));
  check(Boolean(cMcp.mcpServers["other-mcp"]) && Boolean(cMcp.mcpServers["local-aide"]), "install-config preserves third-party MCP servers");
  const aMcp = JSON.parse(readFileSync(join(fakeAgy, "mcp_config.json"), "utf8"));
  check(Boolean(aMcp.mcpServers["local-aide"]?.tools?.local_analyze) && !aMcp.mcpServers["local-aide"]?.tools?.local_aide, "install-config registers v4 consolidated Antigravity tools");

  // ── 8. sync-to-nas + verify-mirror SHA-256 parity, drift, and prune ──
  const fakeNas = join(tmp, "fake-nas");
  mkdirSync(join(fakeNas, "monitor"), { recursive: true });
  writeFileSync(join(fakeNas, "monitor", "StaleLegacy.xaml.cs"), "old stale file", "utf8");
  const syncRes = syncMirror({ rootDir: ROOT_DIR, targetDir: fakeNas, prune: true });
  check(syncRes.pruned.includes("monitor/StaleLegacy.xaml.cs"), "sync-to-nas --prune removes unlisted stale files");
  const verOk = verifyMirror({ rootDir: ROOT_DIR, targetDir: fakeNas });
  check(verOk.ok === true && verOk.checked >= 40, `verify-mirror passes SHA-256 parity (${verOk.checked} files)`);
  // Mutate 1 byte and prove drift detection catches it
  writeFileSync(join(fakeNas, "README.md"), readFileSync(join(fakeNas, "README.md"), "utf8") + "\ndrift", "utf8");
  const verDrift = verifyMirror({ rootDir: ROOT_DIR, targetDir: fakeNas });
  check(verDrift.ok === false && verDrift.drifted.includes("README.md"), "verify-mirror detects 1-byte SHA-256 content drift");

  // ── 9. doctor.mjs --offline report structure ──
  syncMirror({ rootDir: ROOT_DIR, targetDir: fakeNas, prune: true });
  const docReport = await runDoctor({ rootDir: ROOT_DIR, offline: true, nasTarget: fakeNas, homeDir: fakeHome });
  check(docReport.schemaVersion === 1 && docReport.mode === "offline", "doctor.mjs returns valid schemaVersion 1 offline report");
  check(!docReport.checks.some((c) => c.status === "fail"), `doctor.mjs offline has 0 hard failures (status=${docReport.status})`);
  check(docReport.checks.some((c) => c.id === "mirror.nas_parity" && c.status === "pass"), "doctor.mjs verifies NAS SHA-256 parity");
} finally {
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log(`\n=== verify-hardening: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
