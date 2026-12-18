import { loadRuntimeConfig } from "../adapters/config.mjs";
import { fetchGraphifyDelta, renderGraphifyDeltaSection } from "../adapters/graphify-delta.mjs";
import { createPendingStore } from "../adapters/state-store.mjs";

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "prompt-translator", version: "1.0.0" };

const TURN_CONTEXT_INPUT_SCHEMA = {
  type: "object",
  properties: {
    workspaceRoot: {
      type: "string",
      description: "Workspace root path; narrows the translation lookup and scopes the graph delta.",
    },
    conversationId: {
      type: "string",
      description: "Optional conversation identifier to narrow lookup.",
    },
  },
  additionalProperties: false,
};
const TURN_CONTEXT_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

// get_translated_prompt stays only while the installed ~/.cursor rule still names it (until the U8 re-render).
const TURN_CONTEXT_TOOL_NAMES = new Set(["turn_context", "get_translated_prompt"]);

const TOOLS = [
  {
    name: "turn_context",
    description:
      "Call once at the start of each new user message. Returns this turn's [Clarified Prompt] (consumed on read) and the pending [Auto-Graphify Delta] for the workspace, or NONE when neither is waiting. Zero LLM calls.",
    inputSchema: TURN_CONTEXT_INPUT_SCHEMA,
    annotations: TURN_CONTEXT_ANNOTATIONS,
  },
  {
    name: "get_translated_prompt",
    description: "Deprecated alias of turn_context; returns the same text.",
    inputSchema: TURN_CONTEXT_INPUT_SCHEMA,
    annotations: TURN_CONTEXT_ANNOTATIONS,
  },
];

function buildTurnContext(args) {
  const workspaceRoot = typeof args.workspaceRoot === "string" && args.workspaceRoot.trim() ? args.workspaceRoot.trim() : null;
  const cfg = loadRuntimeConfig();
  const store = createPendingStore(cfg.homeDir);
  const rec = store.loadNewestCursorHandoff(Date.now(), {
    workspaceRoot,
    conversationId: typeof args.conversationId === "string" ? args.conversationId : null,
  });
  if (rec) store.consumePending(rec);
  const sections = [rec?.rewrittenPrompt, renderGraphifyDeltaSection(fetchGraphifyDelta(cfg, { workspaceRoot }))].filter(Boolean);
  return sections.length ? sections.join("\n\n") : "NONE";
}

function sendMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function handleRequest(req) {
  const { id, method, params } = req || {};
  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }

  if (method === "initialize") {
    return sendMessage({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    });
  }

  if (method === "ping") {
    return sendMessage({ jsonrpc: "2.0", id, result: {} });
  }

  if (method === "tools/list") {
    return sendMessage({
      jsonrpc: "2.0",
      id,
      result: { tools: TOOLS },
    });
  }

  if (method === "tools/call") {
    const toolName = params?.name;
    const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
    if (!TURN_CONTEXT_TOOL_NAMES.has(toolName)) {
      return sendMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      });
    }
    return sendMessage({
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: buildTurnContext(args) }] },
    });
  }

  if (id !== undefined) {
    sendMessage({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split(/\r?\n/);
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      handleRequest(JSON.parse(trimmed));
    } catch {}
  }
});
