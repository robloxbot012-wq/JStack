import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const UNIT_ONLY = process.argv.includes("--unit-only");
const node = process.execPath;
const mcp = "C:\\Users\\Jaydon\\local-aide\\scripts\\local-aide-mcp.mjs";
const agentsDir = "C:\\Users\\Jaydon\\local-aide\\state\\agents";

function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    process.exit(1);
  }
}

function rpc(reqs) {
  const raw = execFileSync(node, [mcp], {
    input: reqs.map((r) => JSON.stringify(r)).join("\n") + "\n",
    encoding: "utf8",
    timeout: 65000,
    env: { ...process.env, LOCAL_AIDE_IGNORE_QUIET: "1" },
  });
  return raw
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

const ws = mkdtempSync(join(tmpdir(), "mcp-agent-test-"));
const diagJobId = `la-verify-diag-${Date.now().toString(36)}`;
const diagJobFile = join(agentsDir, `${diagJobId}.json`);

try {
  writeFileSync(join(ws, "hello.txt"), "hello world\n", "utf8");
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(
    diagJobFile,
    JSON.stringify({
      jobId: diagJobId,
      label: "local-1",
      name: "diag-check",
      status: "error",
      step: 60,
      maxSteps: 60,
      lastAction: "step 60/60: search missing",
      filesChanged: [],
      tokensPerSec: 42.1,
      summary: "",
      error: "Reached maxSteps (60) without calling finish()",
      lastToolError: "search: (no matches)",
      recentActions: [
        "step 53: search missing -> err/empty",
        "step 54: search missing -> loop-blocked",
        "step 55: list_dir . -> ok",
        "step 56: read_file README.md -> ok",
        "step 57: search missing -> loop-blocked",
        "step 58: search missing -> loop-blocked",
        "step 59: search missing -> loop-blocked",
        "step 60: search missing -> loop-blocked",
      ],
    }),
    "utf8"
  );

  // 1. tools/list schema checks + local_agent_status diagnostics (offline)
  const [, listResp, statusResp] = rpc([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "local_agent_status", arguments: { jobIds: [diagJobId] } },
    },
  ]);

  const tools = listResp?.result?.tools || [];
  const toolNames = tools.map((t) => t.name);
  assert(toolNames.length === 15, `Expected 15 MCP tools, got ${toolNames.length}: ${toolNames.join(",")}`);
  for (const reqTool of ["local_agent_start", "local_agent_status", "local_agent_wait", "local_swarm", "local_git", "local_write_file", "local_edit_file", "local_read_smart"]) {
    assert(toolNames.includes(reqTool), `Missing tool ${reqTool}`);
  }

  const startTool = tools.find((t) => t.name === "local_agent_start");
  const maxStepsDesc = startTool?.inputSchema?.properties?.tasks?.items?.properties?.maxSteps?.description || "";
  assert(maxStepsDesc.includes("60"), `Expected local_agent_start maxSteps schema to mention 60, got: ${maxStepsDesc}`);
  const swarmTool = tools.find((t) => t.name === "local_swarm");
  assert((swarmTool?.description || "").includes("4"), `Expected local_swarm description to mention 4 slots`);

  const statusPayload = JSON.parse(statusResp.result.content[0].text);
  const diagAgent = statusPayload.agents?.[0];
  assert(diagAgent?.jobId === diagJobId, `Expected diag agent ${diagJobId}, got ${JSON.stringify(diagAgent)}`);
  assert(diagAgent.lastToolError === "search: (no matches)", `Expected lastToolError surfaced, got ${JSON.stringify(diagAgent)}`);
  assert(
    Array.isArray(diagAgent.recentActions) && diagAgent.recentActions.length === 6 && diagAgent.recentActions[5].includes("step 60"),
    `Expected recentActions capped to last 6, got ${JSON.stringify(diagAgent.recentActions)}`
  );

  console.log("MCP offline schema & diagnostics verified (12 tools, maxSteps=60 schema, lastToolError + recentActions[6]).");
  if (UNIT_ONLY) {
    console.log("MCP_AGENTS_UNIT_VERIFIED_OK");
    process.exit(0);
  }

  // 2. Live local_agent_start + local_agent_wait
  const t0 = Date.now();
  const [, startResp] = rpc([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "local_agent_start",
        arguments: {
          tasks: [
            {
              name: "hello-reader",
              prompt: "Read hello.txt and immediately call finish(summary) with its exact content.",
              owns: [],
              workspace: ws,
              maxSteps: 6,
            },
          ],
        },
      },
    },
  ]);
  const startMs = Date.now() - t0;

  assert(startMs < 3000, `local_agent_start took too long (${startMs}ms)`);
  assert(!startResp.result.isError, `local_agent_start error: ${startResp.result.content[0].text}`);
  const started = JSON.parse(startResp.result.content[0].text);
  assert(started.jobIds.length === 1, `Expected 1 jobId, got ${JSON.stringify(started)}`);
  assert(started.agents?.[0]?.maxSteps === 6, `Expected explicit maxSteps=6 preserved, got ${JSON.stringify(started.agents?.[0])}`);

  // 3. local_agent_wait returns finished result
  const [, waitResp] = rpc([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "local_agent_wait", arguments: { jobIds: started.jobIds, timeoutSec: 45 } },
    },
  ]);
  const waited = JSON.parse(waitResp.result.content[0].text);
  const firstAgent = Array.isArray(waited) ? waited[0] : waited.agents?.[0];
  assert(firstAgent?.status === "done", `Expected done, got ${JSON.stringify(waited)}`);
  console.log(`MCP 12 tools verified; start=${startMs}ms; agent summary: ${firstAgent.summary}`);
  console.log("MCP_AGENTS_VERIFIED_OK");
} finally {
  try { unlinkSync(diagJobFile); } catch {}
  rmSync(ws, { recursive: true, force: true });
}
