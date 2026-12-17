import { loadRuntimeConfig } from "../adapters/config.mjs";
import { createPendingStore } from "../adapters/state-store.mjs";

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "prompt-translator", version: "1.0.0" };

const TOOLS = [
  {
    name: "get_translated_prompt",
    description:
      "Reads and consumes the latest locally translated technical prompt prepared by prompt-translator for the current Cursor turn. Fast local file read (<5ms, zero LLM calls). Call once at the start of a new user message; returns NONE if no translation is waiting.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceRoot: {
          type: "string",
          description: "Optional workspace root path to narrow lookup.",
        },
        conversationId: {
          type: "string",
          description: "Optional conversation identifier to narrow lookup.",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
];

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
    if (toolName !== "get_translated_prompt") {
      return sendMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      });
    }

    const cfg = loadRuntimeConfig();
    const store = createPendingStore(cfg.homeDir);
    const rec = store.loadNewestCursorHandoff(Date.now(), {
      workspaceRoot: typeof args.workspaceRoot === "string" ? args.workspaceRoot : null,
      conversationId: typeof args.conversationId === "string" ? args.conversationId : null,
    });

    if (!rec) {
      return sendMessage({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "NONE" }] },
      });
    }

    store.consumePending(rec);
    return sendMessage({
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: rec.rewrittenPrompt }] },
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
