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
    const toolName = String(
      payload.toolCall?.name ||
      payload.toolCall?.toolName ||
      payload.toolCall?.args?.toolName ||
      payload.toolCall?.args?.name ||
      payload.tool_name ||
      ""
    );
    const args = payload.toolCall?.args || payload.tool_input || payload.input || {};
    const cmdLine = String(args.CommandLine || args.command || "");
    const hay = `${toolName} ${cmdLine} ${raw.slice(0, 2000)}`;

    const isLocalMcp = /local_(aide|skeleton|repomap|search|diff|git|run_triage|compact|swarm|agent_start|agent_status|agent_wait)/i.test(hay);
    const isLocalLlm = /local_(aide|search|diff|git|run_triage|compact|swarm|agent_start)/i.test(hay);
    const isLocalPs1 = /local-aide\.ps1|local-git\.mjs/i.test(cmdLine);
    if (!isLocalMcp && !isLocalPs1) process.exit(0);

    const convRaw = String(payload.conversationId || payload.conversation_id || payload.session_id || "");
    if (!convRaw) process.exit(0);

    const convKey = convRaw.replace(/[^a-zA-Z0-9_-]/g, "_");
    mkdirSync(SESSIONS_DIR, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(join(SESSIONS_DIR, `${convKey}.call`), now, "utf8");
    if (isLocalLlm || isLocalPs1) {
      writeFileSync(join(SESSIONS_DIR, `${convKey}.llm`), now, "utf8");
    }
    if (/local_swarm/i.test(hay)) {
      writeFileSync(join(SESSIONS_DIR, `${convKey}.swarm`), now, "utf8");
    }
    if (/local_agent_start/i.test(hay)) {
      writeFileSync(join(SESSIONS_DIR, `${convKey}.agents`), now, "utf8");
    }
  } catch {}
  process.exit(0);
});
