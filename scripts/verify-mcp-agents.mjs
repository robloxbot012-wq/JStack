import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const node = process.execPath;
const mcp = "C:\\Users\\Jaydon\\local-aide\\scripts\\local-aide-mcp.mjs";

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
try {
  writeFileSync(join(ws, "hello.txt"), "hello world\n", "utf8");

  // 1. tools/list has all 11 tools including local_agent_start/status/wait
  const t0 = Date.now();
  const [initResp, listResp, startResp] = rpc([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    {
      jsonrpc: "2.0",
      id: 3,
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

  const toolNames = (listResp?.result?.tools || []).map((t) => t.name);
  assert(toolNames.length === 11, `Expected 11 MCP tools, got ${toolNames.length}: ${toolNames.join(",")}`);
  for (const reqTool of ["local_agent_start", "local_agent_status", "local_agent_wait"]) {
    assert(toolNames.includes(reqTool), `Missing tool ${reqTool}`);
  }
  assert(startMs < 3000, `local_agent_start took too long (${startMs}ms)`);
  const started = JSON.parse(startResp.result.content[0].text);
  assert(started.jobIds.length === 1, `Expected 1 jobId, got ${JSON.stringify(started)}`);

  // 2. local_agent_wait returns finished result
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
  assert(waited[0].status === "done", `Expected done, got ${JSON.stringify(waited[0])}`);
  console.log(`MCP 11 tools verified; start=${startMs}ms; agent summary: ${waited[0].summary}`);
  console.log("MCP_AGENTS_VERIFIED_OK");
} finally {
  rmSync(ws, { recursive: true, force: true });
}
