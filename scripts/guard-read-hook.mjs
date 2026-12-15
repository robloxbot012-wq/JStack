import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isOllamaReachable } from "./runtime-config.mjs";
import { getLocalAiDisabledReason } from "./training-guard.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");
const STATE_DIR = join(ROOT_DIR, "state");
const OPTOUT_DIR = join(STATE_DIR, "optout");
const LAST_CALL_FILE = join(STATE_DIR, "last-call.txt");
const LAST_LLM_CALL_FILE = join(STATE_DIR, "last-llm-call.txt");
const SESSIONS_DIR = join(STATE_DIR, "sessions");

const MAX_FULL_LINES = 150;
const MAX_RANGE_LINES = 120;
const OPTOUT_TTL_MS = 2 * 60 * 60 * 1000;
const LAST_CALL_TTL_MS = 15 * 60 * 1000;

const BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".svg",
  ".pdf", ".mp4", ".mov", ".avi", ".mp3", ".wav", ".ogg", ".zip", ".gz", ".tar", ".7z", ".exe", ".dll", ".pdb", ".woff", ".woff2", ".ttf"
]);

function argVal(flag, def) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : def;
}

const platform = argVal("--platform", "antigravity");
const mode = argVal("--mode", "read");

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
  if (mode === "optout") {
    process.stdout.write(JSON.stringify({ continue: true }) + "\n");
  } else if (platform === "cursor") {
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

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (raw += chunk));
process.stdin.on("end", async () => {
  try {
    const payload = JSON.parse(raw || "{}");
    if (checkAndRecordOptout(payload)) return emitAllow();
    if (mode === "optout") return emitAllow();
    if (await getLocalAiDisabledReason()) return emitAllow();

    const args = payload.toolCall?.args || payload.tool_input || payload.input || payload;
    let filePath = String(
      args.Path || args.AbsolutePath || args.path || args.file_path || args.target_file || ""
    );
    if (!filePath) return emitAllow();

    const baseCwd = String(payload.cwd || payload.workspace_roots?.[0] || process.cwd());
    if (!isAbsolute(filePath)) filePath = resolve(baseCwd, filePath);
    if (!existsSync(filePath)) return emitAllow();

    const ext = extname(filePath).toLowerCase();
    if (BINARY_EXTS.has(ext)) return emitAllow();

    const st = statSync(filePath);
    if (!st.isFile()) return emitAllow();

    const startLine = Number(args.StartLine ?? args.offset ?? args.start_line_one_indexed ?? 0);
    const endLine = Number(args.EndLine ?? args.end_line_one_indexed ?? 0);
    const limit = Number(args.limit ?? 0);

    const isNarrowRange =
      (startLine > 0 && endLine >= startLine && endLine - startLine + 1 <= MAX_RANGE_LINES) ||
      (limit > 0 && limit <= MAX_RANGE_LINES);

    // Allow internal config/hook files unconditionally on narrow reads (Windows + Linux/macOS)
    const normPath = filePath.replace(/\\/g, "/");
    const isInternalFile = /(^|\/)(users|home|root)\/[^/]+\/(\.?local-aide|\.gemini|\.cursor)\//i.test(normPath);

    if (isNarrowRange) {
      if (isInternalFile) return emitAllow();
      const convRaw = String(payload.conversationId || payload.conversation_id || payload.session_id || "");
      const convKey = convRaw ? convRaw.replace(/[^a-zA-Z0-9_-]/g, "_") : "";
      const hasLlm =
        (convKey && existsSync(join(SESSIONS_DIR, `${convKey}.llm`)) && Date.now() - statSync(join(SESSIONS_DIR, `${convKey}.llm`)).mtimeMs <= LAST_CALL_TTL_MS) ||
        (existsSync(LAST_LLM_CALL_FILE) && Date.now() - statSync(LAST_LLM_CALL_FILE).mtimeMs <= 20000);
      if (hasLlm || !convKey) return emitAllow();
      // In offline Cloud Mode (no reachable Ollama), allow narrow reads freely
      if (!(await isOllamaReachable())) return emitAllow();

      // Anti-chunked-read evasion: cap narrow reads before calling qwen4 (max 2 total, max 1 per >150-line file)
      let lineCount = 0;
      try {
        if (st.size <= 5 * 1024 * 1024) {
          lineCount = readFileSync(filePath, "utf8").replace(/\r?\n$/, "").split(/\r?\n/).length;
        } else {
          lineCount = MAX_FULL_LINES + 1;
        }
      } catch {}
      if (lineCount <= MAX_FULL_LINES) return emitAllow();

      const trackerPath = join(SESSIONS_DIR, `${convKey}.reads.json`);
      let tracker = { count: 0, files: {}, updatedAt: Date.now() };
      try {
        if (existsSync(trackerPath)) {
          const parsed = JSON.parse(readFileSync(trackerPath, "utf8"));
          if (parsed && Date.now() - Number(parsed.updatedAt || 0) <= LAST_CALL_TTL_MS) {
            tracker = { count: Number(parsed.count || 0), files: parsed.files || {}, updatedAt: Date.now() };
          }
        }
      } catch {}

      const fileKey = normPath.toLowerCase();
      const prevForFile = Number(tracker.files[fileKey] || 0);
      if (prevForFile >= 1 || tracker.count >= 2) {
        return emitDeny(
          `Blocked chunked read_file evasion (${tracker.count} narrow reads without calling qwen4 yet; "${filePath}" has ${lineCount} lines). Call local_aide(files=["${filePath}"], prompt="...") to analyze/summarize these files on ServerPC qwen4-35b-a3b:iq4xs with zero cloud tokens first, then perform targeted surgical reads.`
        );
      }
      tracker.count += 1;
      tracker.files[fileKey] = prevForFile + 1;
      tracker.updatedAt = Date.now();
      try {
        mkdirSync(SESSIONS_DIR, { recursive: true });
        writeFileSync(trackerPath, JSON.stringify(tracker), "utf8");
      } catch {}
      return emitAllow();
    }

    // Cursor preToolUse strips offset/limit from Read: allow once THIS conversation called local_skeleton/local_aide
    if (platform === "cursor" && startLine === 0 && endLine === 0 && limit === 0) {
      const convRaw = String(payload.conversationId || payload.conversation_id || payload.session_id || "");
      if (convRaw) {
        const convFile = join(STATE_DIR, "sessions", convRaw.replace(/[^a-zA-Z0-9_-]/g, "_") + ".call");
        if (existsSync(convFile) && Date.now() - statSync(convFile).mtimeMs <= LAST_CALL_TTL_MS) {
          return emitAllow();
        }
      } else if (existsSync(LAST_CALL_FILE) && Date.now() - statSync(LAST_CALL_FILE).mtimeMs <= LAST_CALL_TTL_MS) {
        return emitAllow();
      }
    }

    if (st.size > 5 * 1024 * 1024) {
      return emitDeny(
        `Blocked read of large file (${(st.size / 1048576).toFixed(1)}MB) on "${filePath}" to save cloud tokens. Use local_search or local_aide(files=["${filePath}"], prompt="...") instead.`
      );
    }

    const text = readFileSync(filePath, "utf8");
    const lineCount = text.replace(/\r?\n$/, "").split(/\r?\n/).length;
    if (lineCount <= MAX_FULL_LINES) return emitAllow();

    const msg = `Blocked full-file read (${lineCount} lines > ${MAX_FULL_LINES}) on "${filePath}" to save cloud tokens. Call local_skeleton(files=["${filePath}"]) for instant line-numbered signatures, or local_aide(files=["${filePath}"], prompt="...") to analyze locally, or pass a narrow range (<=${MAX_RANGE_LINES} lines) for a surgical edit.`;
    return emitDeny(msg);
  } catch {
    return emitAllow();
  }
});
