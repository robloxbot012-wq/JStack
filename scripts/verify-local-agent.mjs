import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeTool, runAgentJob } from "./local-agent-runner.mjs";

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
  // Setup broken script + protected file
  writeFileSync(join(ws, "math.js"), "export function add(a, b) { return a - b; }\n", "utf8");
  writeFileSync(join(ws, "secret.txt"), "do not touch\n", "utf8");
  writeFileSync(
    join(ws, "test.js"),
    "import { add } from './math.js';\nif (add(2, 3) !== 5) { console.error('FAIL', add(2, 3)); process.exit(1); }\nconsole.log('OK');\n",
    "utf8"
  );
  writeFileSync(join(ws, "package.json"), '{"type":"module"}\n', "utf8");

  // 1. Unit-test sandbox refusals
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

  // 2. Live qwen4 tool-calling run: fix math.js so `node test.js` prints OK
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

  // 3. Step-cap test: maxSteps=1 stops runaway loop cleanly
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
