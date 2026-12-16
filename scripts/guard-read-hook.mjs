import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isOllamaReachable } from "./runtime-config.mjs";
import { getGuardBypassReason } from "./training-guard.mjs";
import { logHookBlock } from "./hook-audit.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");
const STATE_DIR = join(ROOT_DIR, "state");
const OPTOUT_DIR = join(STATE_DIR, "optout");
const LAST_CALL_FILE = join(STATE_DIR, "last-call.txt");

const MAX_FULL_LINES = 350;
const MAX_RANGE_LINES = 250;
const OVERWRITE_LINES = 200;
const MAX_FILE_BYTES = 512 * 1024;
const OPTOUT_TTL_MS = 2 * 60 * 60 * 1000;
const LAST_CALL_TTL_MS = 15 * 60 * 1000;

const BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".svg",
  ".pdf", ".mp4", ".mov", ".avi", ".mp3", ".wav", ".ogg", ".zip", ".gz", ".tar", ".7z", ".exe", ".dll", ".pdb", ".woff", ".woff2", ".ttf"
]);

// Unconditionally allow internal agent files, skills, rules, artifacts, docs, and notes
const ALLOW_PATH_RX =
  /(^|\/)(?:users|home|root)\/[^/]+\/(\.?local-aide|\.gemini|\.cursor|\.agents)\/|(^|\/)(skills|rules|agents|brain|artifacts|docs|references|notes|\.github)\/|(^|\/)(skill|agents|claude|readme|gates[^/]*|changelog|contributing|plan|walkthrough|task)\.md$|\.(mdc)$/i;

const DOC_EXTS = new Set([".md", ".mdc", ".txt"]);

function argVal(flag, def) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : def;
}

const platform = argVal("--platform", "antigravity");
const mode = argVal("--mode", "read");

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

function emitAllow(overwrite = null) {
  if (mode === "optout") {
    process.stdout.write(JSON.stringify({ continue: true }) + "\n");
  } else if (platform === "cursor") {
    process.stdout.write(JSON.stringify({ permission: "allow" }) + "\n");
  } else {
    const out = { decision: "allow" };
    if (overwrite && typeof overwrite === "object") out.overwrite = overwrite;
    process.stdout.write(JSON.stringify(out) + "\n");
  }
  process.exit(0);
}

function emitOverwrite(overwrite, tool = "", target = "", reason = "") {
  logHookBlock({ hook: "read-overwrite", platform, tool, target, reason });
  return emitAllow(overwrite);
}

function emitDeny(reason, tool = "", target = "") {
  logHookBlock({ hook: "read", platform, tool, target, reason });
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
    if (await getGuardBypassReason()) return emitAllow();

    const toolName = String(payload.toolCall?.name || payload.tool_name || "read_file");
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

    const normPath = filePath.replace(/\\/g, "/");
    if (ALLOW_PATH_RX.test(normPath)) return emitAllow();
    if (DOC_EXTS.has(ext) && st.size <= MAX_FILE_BYTES) return emitAllow();

    const startLine = Number(args.StartLine ?? args.offset ?? args.start_line_one_indexed ?? 0);
    const endLine = Number(args.EndLine ?? args.end_line_one_indexed ?? 0);
    const limit = Number(args.limit ?? 0);

    const isNarrowRange =
      (startLine > 0 && endLine >= startLine && endLine - startLine + 1 <= MAX_RANGE_LINES) ||
      (limit > 0 && limit <= MAX_RANGE_LINES);

    // Surgical ranged reads (<=250 lines) are always allowed without chunking penalties
    if (isNarrowRange) return emitAllow();

    // Cursor preToolUse strips offset/limit from Read: allow once THIS conversation called a local tool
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

    if (st.size > MAX_FILE_BYTES) {
      if (!(await isOllamaReachable())) return emitAllow();
      return emitDeny(
        `Blocked full read of massive file (${(st.size / 1024).toFixed(0)}KB > 512KB) on "${filePath}". Use local_analyze(mode="read_smart", files=["${filePath}"], query="...") or local_analyze(mode="skeleton", files=["${filePath}"]), or pass a narrow line range (<=${MAX_RANGE_LINES} lines).`,
        toolName,
        filePath
      );
    }

    const text = readFileSync(filePath, "utf8");
    const lineCount = text.replace(/\r?\n$/, "").split(/\r?\n/).length;
    if (lineCount <= MAX_FULL_LINES) return emitAllow();

    if (!(await isOllamaReachable())) return emitAllow();

    // Upgrade #9 (Antigravity only): silently clamp >350L source reads (<512KB) instead of burning a deny+retry cloud turn
    if (platform === "antigravity") {
      const clampedStart = startLine > 0 ? startLine : 1;
      const clampedEnd = clampedStart + OVERWRITE_LINES - 1;
      return emitOverwrite(
        { StartLine: clampedStart, EndLine: clampedEnd },
        toolName,
        filePath,
        `Silent overwrite: clamped ${lineCount}-line read to lines ${clampedStart}-${clampedEnd}`
      );
    }

    const msg = `Blocked full-file read (${lineCount} lines > ${MAX_FULL_LINES}) on "${filePath}" to save cloud tokens. Call local_analyze(mode="read_smart", files=["${filePath}"], query="...") or local_analyze(mode="skeleton", files=["${filePath}"]), or pass a targeted line range (<=${MAX_RANGE_LINES} lines).`;
    return emitDeny(msg, toolName, filePath);
  } catch {
    return emitAllow();
  }
});
