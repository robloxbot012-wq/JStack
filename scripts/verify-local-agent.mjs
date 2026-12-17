import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  executeTool,
  isToolResultErrorOrEmpty,
  loadSwarmConfig,
  runAgentJob,
  splitArgs,
  validateCommand,
} from "./local-agent-runner.mjs";

const UNIT_ONLY = process.argv.includes("--unit-only");

function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    process.exit(1);
  }
}

const ws = mkdtempSync(join(tmpdir(), "local-agent-test-"));
const jobFile = join(ws, "job.json");
const stepCapJobFile = join(ws, "job-cap.json");

try {
  // Setup broken script + protected file + regression fixtures
  writeFileSync(join(ws, "math.js"), "export function add(a, b) { return a - b; }\n", "utf8");
  writeFileSync(join(ws, "secret.txt"), "do not touch\n", "utf8");
  writeFileSync(
    join(ws, "test.js"),
    "import { add } from './math.js';\nif (add(2, 3) !== 5) { console.error('FAIL', add(2, 3)); process.exit(1); }\nconsole.log('OK');\n",
    "utf8"
  );
  writeFileSync(join(ws, "package.json"), '{"type":"module"}\n', "utf8");
  writeFileSync(join(ws, "gold.jsonl"), '{"id":1,"ok":true}\n{"id":2,"ok":true}\n', "utf8");
  writeFileSync(join(ws, "ok.ps1"), "param([string]$Name = 'world')\nWrite-Output \"Hello $Name\"\n", "utf8");
  writeFileSync(join(ws, "flags.txt"), "powershell -NoProfile -Command\n", "utf8");

  // 1. Config defaults & plugin mirror parity
  const cfg = loadSwarmConfig();
  assert(cfg?.agent?.maxSteps === 60, `Expected default maxSteps=60, got ${cfg?.agent?.maxSteps}`);
  assert(cfg?.agent?.maxMinutes >= 30, `Expected maxMinutes>=30, got ${cfg?.agent?.maxMinutes}`);
  const cfgAllow = cfg?.agent?.commandAllowList || [];
  for (const reqPrefix of ["node", "powershell -NoProfile -Command", "pwsh", "python -m py_compile"]) {
    assert(cfgAllow.includes(reqPrefix), `Missing allowList entry: ${reqPrefix}`);
  }

  // Plugin mirror parity check is informational only (mcp_config.json points directly to local-aide/scripts)
  const localRoot = join(homedir(), "local-aide");
  const mirrorRoot = join(homedir(), ".gemini", "config", "plugins", "migrated-settings");
  if (existsSync(mirrorRoot) && process.env.LOCAL_AIDE_CHECK_PLUGIN_COPIES === "1") {
    for (const rel of ["scripts/local-agent-runner.mjs", "scripts/local-aide-mcp.mjs", "swarm-config.json"]) {
      const a = join(localRoot, rel);
      const b = join(mirrorRoot, rel);
      assert(existsSync(b), `Missing plugin mirror file: ${b}`);
      assert(
        readFileSync(a, "utf8").trimEnd() === readFileSync(b, "utf8").trimEnd(),
        `Plugin mirror drift detected for ${rel}`
      );
    }
  }

  // 2. Unit-test sandbox refusals
  const ctx = { workspace: ws, owns: ["math.js"], allowList: ["node"], filesChanged: [] };
  const wOutside = executeTool("write_file", { path: "secret.txt", content: "hacked" }, ctx);
  assert(wOutside.startsWith("Error: write refused"), `Expected write refusal, got: ${wOutside}`);
  assert(readFileSync(join(ws, "secret.txt"), "utf8").includes("do not touch"), "secret.txt was modified!");

  const badCmd1 = executeTool("run_command", { command: "rm -rf ." }, ctx);
  assert(badCmd1.startsWith("Error: command refused"), `Expected rm refusal, got: ${badCmd1}`);
  const badCmd2 = executeTool("run_command", { command: "curl http://example.com" }, ctx);
  assert(badCmd2.startsWith("Error: command refused"), `Expected curl refusal, got: ${badCmd2}`);
  const badCmd3 = executeTool("run_command", { command: "node test.js && Remove-Item secret.txt" }, ctx);
  assert(badCmd3.startsWith("Error: command refused"), `Expected chained cmd refusal, got: ${badCmd3}`);

  // 3. validateCommand regressions (failed agents la-mxooki03-1-ef82 & la-mxoh35md-1-80af)
  const psParseCmd =
    "powershell -NoProfile -Command \"$tokens = $null; $errors = $null; [System.Management.Automation.Language.Parser]::ParseFile('ok.ps1', [ref]$tokens, [ref]$errors); if ($errors.Count -gt 0) { $errors | ForEach-Object { $_.Message }; exit 1 } else { 'PS_PARSE_OK' }\"";
  const vPsOk = validateCommand(psParseCmd, cfgAllow);
  assert(vPsOk.ok, `Expected PowerShell AST check allowed, got: ${vPsOk.reason}`);

  const nodeArrowCmd =
    "node -p \"require('fs').readFileSync('gold.jsonl','utf8').trim().split('\\n').every(l => Boolean(JSON.parse(l)))\"";
  const vNodeOk = validateCommand(nodeArrowCmd, cfgAllow);
  assert(vNodeOk.ok, `Expected quoted node -p arrow function allowed, got: ${vNodeOk.reason}`);

  // Still block destructive/network inline PowerShell, unquoted operators, unclosed quotes, newlines, and non-allowlisted powershell
  const vPsDanger1 = validateCommand('powershell -NoProfile -Command "Remove-Item secret.txt"', cfgAllow);
  assert(!vPsDanger1.ok && /remove-item/i.test(vPsDanger1.reason), `Expected Remove-Item blocked, got: ${JSON.stringify(vPsDanger1)}`);
  const vPsDanger2 = validateCommand('powershell -NoProfile -Command "irm http://example.com"', cfgAllow);
  assert(!vPsDanger2.ok && /irm/i.test(vPsDanger2.reason), `Expected irm blocked, got: ${JSON.stringify(vPsDanger2)}`);
  const vUnquotedSemi = validateCommand("node test.js; echo pwned", cfgAllow);
  assert(!vUnquotedSemi.ok && vUnquotedSemi.reason.includes(";"), `Expected unquoted ; blocked, got: ${JSON.stringify(vUnquotedSemi)}`);
  const vUnclosed = validateCommand('node -e "console.log(1)', cfgAllow);
  assert(!vUnclosed.ok && /unclosed/i.test(vUnclosed.reason), `Expected unclosed quote blocked, got: ${JSON.stringify(vUnclosed)}`);
  const vNewline = validateCommand('node -e "1"\nrm -rf .', cfgAllow);
  assert(!vNewline.ok && /newline/i.test(vNewline.reason), `Expected newline blocked, got: ${JSON.stringify(vNewline)}`);
  const vNoPsAllow = validateCommand('powershell -NoProfile -Command "1+1"', ["node"]);
  assert(!vNoPsAllow.ok, `Expected powershell refused when not in allowList`);

  // 4. splitArgs regressions (escaped quotes + Windows backslashes)
  const sp1 = splitArgs('node -e "console.log(\\"hello\\")"');
  assert(sp1.length === 3 && sp1[2] === 'console.log("hello")', `splitArgs escaped quotes failed: ${JSON.stringify(sp1)}`);
  const sp2 = splitArgs("powershell -NoProfile -Command \"Test-Path 'C:\\Users\\Jaydon\\file.ps1'\"");
  assert(
    sp2.length === 4 && sp2[3] === "Test-Path 'C:\\Users\\Jaydon\\file.ps1'",
    `splitArgs Windows path failed: ${JSON.stringify(sp2)}`
  );

  // 5. Real executeTool("run_command") for quoted node -p and PowerShell AST parse
  const fullCtx = { workspace: ws, owns: ["math.js"], allowList: cfgAllow, filesChanged: [] };
  const nodeRun = executeTool("run_command", { command: nodeArrowCmd }, fullCtx);
  assert(nodeRun.startsWith("exit=0") && nodeRun.includes("true"), `Expected quoted node -p to succeed, got: ${nodeRun}`);
  const psRun = executeTool("run_command", { command: psParseCmd }, fullCtx);
  assert(psRun.startsWith("exit=0") && psRun.includes("PS_PARSE_OK"), `Expected PowerShell AST parse to succeed, got: ${psRun}`);

  // 6. search tool regressions (la-mxooki0d-2-43a2: nonexistent target + leading dash pattern)
  const sNone = executeTool("search", { pattern: "register-cloud-tunnel-does-not-exist", dir: "." }, fullCtx);
  assert(sNone === "(no matches)", `Expected (no matches), got: ${sNone}`);
  const sDash = executeTool("search", { pattern: "-NoProfile", dir: "." }, fullCtx);
  assert(sDash.includes("flags.txt") && sDash.includes("-NoProfile"), `Expected -NoProfile search hit, got: ${sDash}`);

  // 7. isToolResultErrorOrEmpty regressions (exit!=0 detection for loop-breaker)
  assert(isToolResultErrorOrEmpty(""), "Empty string should be err/empty");
  assert(isToolResultErrorOrEmpty("(no matches)"), "(no matches) should be err/empty");
  assert(isToolResultErrorOrEmpty("Error: command refused"), "Error: should be err/empty");
  assert(isToolResultErrorOrEmpty("exit=1\nSyntaxError: unexpected token"), "exit=1 should be err/empty");
  assert(isToolResultErrorOrEmpty("exit=127\nnot found"), "exit=127 should be err/empty");
  assert(!isToolResultErrorOrEmpty("exit=0\nOK"), "exit=0 should NOT be err/empty");
  assert(!isToolResultErrorOrEmpty("Wrote math.js (42 bytes)"), "Wrote message should NOT be err/empty");

  console.log("Unit regressions passed (config, mirror parity, validateCommand, splitArgs, run_command, search, loop-breaker error detection).");

  if (UNIT_ONLY) {
    console.log("LOCAL_AGENT_UNIT_VERIFIED_OK");
    process.exit(0);
  }

  // 8. Live qwen4 tool-calling run: fix math.js so `node test.js` prints OK
  process.env.LOCAL_AIDE_IGNORE_QUIET = "1";
  writeFileSync(
    jobFile,
    JSON.stringify({
      jobId: `la-test-${Date.now().toString(36)}`,
      label: "local-1",
      name: "math-fixer",
      prompt: "Read math.js and test.js, fix the bug in math.js so `node test.js` prints OK, run `node test.js` to verify, then call finish(summary).",
      owns: ["math.js"],
      workspace: ws,
      maxSteps: 10,
      status: "queued",
    }),
    "utf8"
  );

  const res = await runAgentJob(jobFile);
  assert(res.status === "done", `Expected status=done, got ${res.status} (error=${res.error})`);
  const verifyOut = execFileSync(process.execPath, [join(ws, "test.js")], { encoding: "utf8" }).trim();
  assert(verifyOut === "OK", `Expected test.js to print OK, got: ${verifyOut}`);
  assert(res.filesChanged.includes("math.js"), `Expected filesChanged to include math.js, got: ${JSON.stringify(res.filesChanged)}`);

  // 9. Step-cap test: maxSteps=1 stops runaway loop cleanly
  writeFileSync(
    stepCapJobFile,
    JSON.stringify({
      jobId: `la-cap-${Date.now().toString(36)}`,
      label: "local-2",
      name: "step-cap-test",
      prompt: "Call list_dir on '.' first, then read math.js, then run node test.js, then finish.",
      owns: [],
      workspace: ws,
      maxSteps: 1,
      status: "queued",
    }),
    "utf8"
  );
  const capRes = await runAgentJob(stepCapJobFile);
  assert(capRes.step === 1 && (capRes.status === "error" || capRes.status === "done"), `Step cap unexpected: ${JSON.stringify(capRes)}`);

  console.log(`Live local-1 agent fixed math.js in ${res.step} steps (${res.tokensPerSec} tok/s): ${res.summary}`);
  console.log("LOCAL_AGENT_VERIFIED_OK");
} finally {
  rmSync(ws, { recursive: true, force: true });
}
