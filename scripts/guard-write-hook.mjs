import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isOllamaReachable } from "./runtime-config.mjs";
import { getLocalAiDisabledReason } from "./training-guard.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");
const STATE_DIR = join(ROOT_DIR, "state");
const OPTOUT_DIR = join(STATE_DIR, "optout");
const LAST_CALL_FILE = join(STATE_DIR, "last-call.txt");
const LAST_LLM_CALL_FILE = join(STATE_DIR, "last-llm-call.txt");

const MAX_AGE_MS = 15 * 60 * 1000;
const LARGE_WRITE_LINES = 60;
const LARGE_WRITE_MAX_AGE_MS = 75 * 1000;
const OPTOUT_TTL_MS = 2 * 60 * 60 * 1000;

const platformIdx = process.argv.indexOf("--platform");
const platform = platformIdx >= 0 ? process.argv[platformIdx + 1] : "antigravity";

function inQuietHours() {
  const now = new Date();
  const utc8 = new Date(now.getTime() + 8 * 3600 * 1000);
  const hm = utc8.getUTCHours() * 100 + utc8.getUTCMinutes();
  return hm >= 30 && hm < 600;
}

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

function emitDeny(reason) {
  if (platform === "cursor") {
    process.stdout.write(JSON.stringify({ permission: "deny", agent_message: reason, user_message: reason }) + "\n");
  } else {
    process.stdout.write(JSON.stringify({ decision: "deny", reason }) + "\n");
  }
  process.exit(0);
}

function checkPort(host, port, timeoutMs = 250) {
  return new Promise((resolvePromise) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (!done) {
        done = true;
        sock.destroy();
        resolvePromise(ok);
      }
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
    sock.connect(port, host);
  });
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (raw += chunk));
process.stdin.on("end", async () => {
  try {
    const payload = JSON.parse(raw || "{}");
    if (checkAndRecordOptout(payload)) return emitAllow();
    if (await getLocalAiDisabledReason()) return emitAllow();

    const args = payload.toolCall?.args || payload.tool_input || payload.input || payload;
    const filePath = String(
      args.Path || args.TargetFile || args.path || args.file_path || args.target_file || ""
    ).replace(/\\/g, "/");

    const isGuardBootstrap =
      /(^|\/)\.?local-aide\/scripts\/(guard-[^/]+\.mjs|training-guard\.mjs|track-local-call\.mjs)$/i.test(filePath) ||
      /(^|\/)(users|home|root)\/[^/]+\/(\.gemini|\.cursor)\//i.test(filePath);
    if (isGuardBootstrap) {
      return emitAllow();
    }

    const writeContent = String(args.Content ?? args.CodeContent ?? args.content ?? args.contents ?? "");
    const writeLineCount = writeContent ? writeContent.replace(/\r?\n$/, "").split(/\r?\n/).length : 0;
    const isLargeWrite = writeLineCount > LARGE_WRITE_LINES;
    const requiredAgeMs = isLargeWrite ? LARGE_WRITE_MAX_AGE_MS : MAX_AGE_MS;

    const convRaw = String(payload.conversationId || payload.conversation_id || payload.session_id || "");
    if (convRaw) {
      const convLlm = join(STATE_DIR, "sessions", convRaw.replace(/[^a-zA-Z0-9_-]/g, "_") + ".llm");
      if (existsSync(convLlm) && Date.now() - statSync(convLlm).mtimeMs <= requiredAgeMs) {
        return emitAllow();
      }
      // Fallback for fresh qwen4 calls in this session if PostToolUse didn't refresh the per-conversation .llm file
      if (existsSync(LAST_LLM_CALL_FILE) && Date.now() - statSync(LAST_LLM_CALL_FILE).mtimeMs <= LARGE_WRITE_MAX_AGE_MS) {
        return emitAllow();
      }
    } else if (existsSync(LAST_LLM_CALL_FILE)) {
      const ageMs = Date.now() - statSync(LAST_LLM_CALL_FILE).mtimeMs;
      if (ageMs <= requiredAgeMs) return emitAllow();
    }

    if (!(await isOllamaReachable())) return emitAllow();

    const msg = isLargeWrite
      ? `Blocked large write_file (${writeLineCount} lines > ${LARGE_WRITE_LINES}): Requires a fresh qwen4 call within the last ${Math.round(LARGE_WRITE_MAX_AGE_MS / 1000)}s. Draft or generate large files via local_aide(prompt=...) or local_agent_start(...) on qwen4-35b-a3b:iq4xs first, then write.`
      : "Blocked write/edit: You have not called qwen4 yet in this task (local_skeleton/local_repomap are zero-LLM parsers). Call local_aide(prompt=...) / local_aide(files=[...], prompt=...) (or local_search / local_diff / local_run_triage) on qwen4-35b-a3b:iq4xs first, then apply the edits.";
    return emitDeny(msg);
  } catch {
    return emitAllow();
  }
});
