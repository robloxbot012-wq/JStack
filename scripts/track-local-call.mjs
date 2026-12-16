import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SESSIONS_DIR = join(resolve(__dirname, ".."), "state", "sessions");

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (raw += c));
process.stdin.on("end", () => {
  try {
    const payload = JSON.parse(raw || "{}");
    const rawToolName = String(payload.toolCall?.name || payload.tool_name || "");
    let args = payload.toolCall?.args ?? payload.tool_input ?? payload.input ?? {};
    if (typeof args === "string") {
      try { args = JSON.parse(args); } catch { args = {}; }
    }
    if (!args || typeof args !== "object") args = {};
    const effectiveArgs = args.arguments && typeof args.arguments === "object" ? args.arguments : args;
    const cmdLine = String(effectiveArgs.CommandLine || effectiveArgs.command || args.CommandLine || args.command || "");
    const isShellTool = /^(run_command|Shell)$/i.test(rawToolName);

    let isLocalMcp = false;
    let isLocalLlm = false;
    let isLocalSwarm = false;
    let isLocalAgents = false;
    let isLocalCli = false;

    if (isShellTool) {
      // Shell commands ONLY count when actually invoking local-aide.ps1 or local-git.mjs,
      // never when a command merely mentions "local_aide" in a file path or argument.
      isLocalCli = /(?:^|[\s"'\\/])(local-aide\.ps1|local-git\.mjs)\b/i.test(cmdLine);
    } else {
      const mcpTarget = [
        rawToolName,
        payload.toolCall?.toolName,
        payload.mcp_tool_name,
        args.toolName,
        args.name,
      ]
        .filter(Boolean)
        .join(" ");

      const mode = String(effectiveArgs.mode ?? args.mode ?? "").trim().toLowerCase();
      const action = String(effectiveArgs.action ?? args.action ?? "").trim().toLowerCase();

      const isMetaAnalyze = /(?:^|[^a-z0-9])local_analyze(?:$|[^a-z0-9_])/i.test(mcpTarget);
      const isMetaExecute = /(?:^|[^a-z0-9])local_execute(?:$|[^a-z0-9_])/i.test(mcpTarget);
      const isMetaAgent = /(?:^|[^a-z0-9])local_agent(?:$|[^a-z0-9_])/i.test(mcpTarget);
      const isLegacyMcp = /(?:^|[^a-z0-9])local_(aide|skeleton|repomap|search|diff|git|run_triage|compact|swarm|agent_start|agent_status|agent_wait|write_file|edit_file|read_smart)(?:$|[^a-z0-9_])/i.test(mcpTarget);

      isLocalMcp = isMetaAnalyze || isMetaExecute || isMetaAgent || isLegacyMcp;

      const isLegacyLlm = /(?:^|[^a-z0-9])local_(aide|search|diff|git|run_triage|compact|swarm|agent_start|write_file|edit_file|read_smart)(?:$|[^a-z0-9_])/i.test(mcpTarget);
      const isMetaAnalyzeLlm = isMetaAnalyze && mode !== "skeleton" && mode !== "repomap";
      const isMetaAgentLlm = isMetaAgent && (action === "start" || action === "swarm");
      isLocalLlm = isLegacyLlm || isMetaAnalyzeLlm || isMetaExecute || isMetaAgentLlm;

      const isLegacySwarm = /(?:^|[^a-z0-9])local_swarm(?:$|[^a-z0-9_])/i.test(mcpTarget);
      isLocalSwarm = isLegacySwarm || (isMetaAgent && action === "swarm");

      const isLegacyAgents = /(?:^|[^a-z0-9])local_agent_start(?:$|[^a-z0-9_])/i.test(mcpTarget);
      isLocalAgents = isLegacyAgents || (isMetaAgent && action === "start");
    }

    if (!isLocalMcp && !isLocalCli) process.exit(0);

    const convRaw = String(payload.conversationId || payload.conversation_id || payload.session_id || "");
    if (!convRaw) process.exit(0);

    const convKey = convRaw.replace(/[^a-zA-Z0-9_-]/g, "_");
    mkdirSync(SESSIONS_DIR, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(join(SESSIONS_DIR, `${convKey}.call`), now, "utf8");
    if (isLocalLlm || isLocalCli) {
      writeFileSync(join(SESSIONS_DIR, `${convKey}.llm`), now, "utf8");
    }
    if (isLocalSwarm) {
      writeFileSync(join(SESSIONS_DIR, `${convKey}.swarm`), now, "utf8");
    }
    if (isLocalAgents) {
      writeFileSync(join(SESSIONS_DIR, `${convKey}.agents`), now, "utf8");
    }
  } catch {}
  process.exit(0);
});
