import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isOllamaReachable } from "./runtime-config.mjs";
import { getGuardBypassReason } from "./training-guard.mjs";
import { logHookBlock } from "./hook-audit.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");
const STATE_DIR = join(ROOT_DIR, "state");
const OPTOUT_DIR = join(STATE_DIR, "optout");
const LAST_CALL_FILE = join(STATE_DIR, "last-call.txt");
const LAST_LLM_CALL_FILE = join(STATE_DIR, "last-llm-call.txt");

const MAX_AGE_MS = 15 * 60 * 1000;
const LARGE_WRITE_LINES = 150;
const OPTOUT_TTL_MS = 2 * 60 * 60 * 1000;

const EDIT_TOOLS_RX = /^(edit_file|StrReplace|Edit|EditNotebook|replace_file_content|multi_replace_file_content)$/i;
const DOC_OR_CONFIG_EXTS = new Set([
  ".md", ".mdc", ".txt", ".json", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".env", ".gitignore", ".dockerignore"
]);

const platformIdx = process.argv.indexOf("--platform");
const platform = platformIdx >= 0 ? process.argv[platformIdx + 1] : "antigravity";

function isOptOutText(text) {
  return /^\s*\/local-aide(\b|[\s,.;:!?]|$)/i.test(String(text || ""));
}

function getOptoutKey(payload) {
  const raw = String(payload.conversationId || payload.conversation_id || payload.session_id || platform);
  return raw.replace(/[^a-zA-Z0-9_-]/g, "_") + ".flag";
}

function checkAndRecordOptout(payload) {
  const text = String(payload.lastUserInput || payload.prompt || "");
  const flagPath = join(OPTOUT_DIR, getOptoutKey(payload));
  if (isOptOutText(text)) {
    try {
      mkdirSync(OPTOUT_DIR, { recursive: true });
      writeFileSync(flagPath, new Date().toISOString(), "utf8");
    } catch {}
    return true;
  }
  if (existsSync(flagPath)) {
    try {
      if (Date.now() - statSync(flagPath).mtimeMs <= OPTOUT_TTL_MS) return true;
    } catch {}
  }
  return false;
}

function emitAllow() {
  if (platform === "cursor") {
    process.stdout.write(JSON.stringify({ permission: "allow" }) + "\n");
  } else {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
  }
  process.exit(0);
}

function emitDeny(reason, tool = "", target = "") {
  logHookBlock({ hook: "write", platform, tool, target, reason });
  if (platform === "cursor") {
    process.stdout.write(JSON.stringify({ permission: "deny", agent_message: reason, user_message: reason }) + "\n");
  } else {
    process.stdout.write(JSON.stringify({ decision: "deny", reason }) + "\n");
  }
  process.exit(0);
}

function hasRecentLocalCall(convRaw) {
  const now = Date.now();
  if (convRaw) {
    const key = convRaw.replace(/[^a-zA-Z0-9_-]/g, "_");
    for (const suffix of [".llm", ".call"]) {
      const p = join(STATE_DIR, "sessions", key + suffix);
      if (existsSync(p) && now - statSync(p).mtimeMs <= MAX_AGE_MS) return true;
    }
  }
  for (const globalFile of [LAST_LLM_CALL_FILE, LAST_CALL_FILE]) {
    if (existsSync(globalFile) && now - statSync(globalFile).mtimeMs <= MAX_AGE_MS) return true;
  }
  return false;
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (raw += chunk));
process.stdin.on("end", async () => {
  try {
    const payload = JSON.parse(raw || "{}");
    if (checkAndRecordOptout(payload)) return emitAllow();
    if (await getGuardBypassReason()) return emitAllow();

    const toolName = String(payload.toolCall?.name || payload.tool_name || "");
    // Never block incremental/surgical edits (eliminates the counterproductive "poke tax")
    if (EDIT_TOOLS_RX.test(toolName)) return emitAllow();

    const args = payload.toolCall?.args || payload.tool_input || payload.input || payload;
    const filePath = String(
      args.Path || args.TargetFile || args.path || args.file_path || args.target_file || ""
    ).replace(/\\/g, "/");

    const isExemptPath =
      /(^|\/)\.?local-aide\/scripts\/(guard-[^/]+\.mjs|post-compress-hook\.mjs|local-macros\.mjs|training-guard\.mjs|track-local-call\.mjs|circuit-breaker\.mjs|hook-audit\.mjs)$/i.test(filePath) ||
      /(^|\/)(?:users|home|root)\/[^/]+\/(\.gemini|\.cursor|\.agents)\//i.test(filePath) ||
      /(^|\/)(skills|rules|agents|brain|artifacts|docs|notes)\//i.test(filePath);
    if (isExemptPath) return emitAllow();

    const ext = extname(filePath).toLowerCase();
    if (DOC_OR_CONFIG_EXTS.has(ext)) return emitAllow();

    const writeContent = String(args.Content ?? args.CodeContent ?? args.content ?? args.contents ?? "");
    const writeLineCount = writeContent ? writeContent.replace(/\r?\n$/, "").split(/\r?\n/).length : 0;
    // Allow small and medium file writes directly (<=150 lines)
    if (writeLineCount <= LARGE_WRITE_LINES) return emitAllow();

    const convRaw = String(payload.conversationId || payload.conversation_id || payload.session_id || "");
    if (hasRecentLocalCall(convRaw)) return emitAllow();

    if (!(await isOllamaReachable())) return emitAllow();

    const msg = `Blocked large new source write (${writeLineCount} lines > ${LARGE_WRITE_LINES}) on "${filePath}" without local offloading. Use local_execute(mode="write_file", path="${filePath}", instruction="...", contextFiles=[...]) or local_execute(mode="apply_patch", edits=[...]) so qwen4-35b-a3b:iq4xs authors it directly on disk with zero cloud output tokens (legacy local_write_file / local_agent also supported).`;
    return emitDeny(msg, toolName || "write_file", filePath);
  } catch {
    return emitAllow();
  }
});
