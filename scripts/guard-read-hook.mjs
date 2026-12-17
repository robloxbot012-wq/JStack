import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, join, resolve } from "node:path";
import { isOllamaReachable, resolveStateDir } from "./runtime-config.mjs";
import { getGuardBypassReason } from "./training-guard.mjs";
import { argVal, checkAndRecordOptout, getHookPlatform, runHookMain } from "./hook-common.mjs";

const MAX_FULL_LINES = 350;
const MAX_RANGE_LINES = 250;
const OVERWRITE_LINES = 200;
const MAX_FILE_BYTES = 512 * 1024;
const LAST_CALL_TTL_MS = 15 * 60 * 1000;

const BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".svg",
  ".pdf", ".mp4", ".mov", ".avi", ".mp3", ".wav", ".ogg", ".zip", ".gz", ".tar", ".7z", ".exe", ".dll", ".pdb", ".woff", ".woff2", ".ttf"
]);

// Unconditionally allow internal agent files, skills, rules, artifacts, docs, and notes
const ALLOW_PATH_RX =
  /(^|\/)(?:users|home|root)\/[^/]+\/(\.?local-aide|\.gemini|\.cursor|\.agents)\/|(^|\/)(skills|rules|agents|brain|artifacts|docs|references|notes|\.github)\/|(^|\/)(skill|agents|claude|readme|gates[^/]*|changelog|contributing|plan|walkthrough|task)\.md$|\.(mdc)$/i;

const DOC_EXTS = new Set([".md", ".mdc", ".txt"]);

const platform = getHookPlatform();
const mode = argVal("--mode", "read");

runHookMain(
  async (payload, { emitAllow, emitOverwrite, emitDeny }) => {
    if (checkAndRecordOptout(payload, platform)) return emitAllow();
    if (mode === "optout") return emitAllow();
    if (await getGuardBypassReason()) return emitAllow();

    const stateDir = resolveStateDir();
    const lastCallFile = join(stateDir, "last-call.txt");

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

    if (isNarrowRange) return emitAllow();

    // Cursor preToolUse strips offset/limit from Read: allow once THIS conversation called a local tool
    if (platform === "cursor" && startLine === 0 && endLine === 0 && limit === 0) {
      const convRaw = String(payload.conversationId || payload.conversation_id || payload.session_id || "");
      if (convRaw) {
        const convFile = join(stateDir, "sessions", convRaw.replace(/[^a-zA-Z0-9_-]/g, "_") + ".call");
        if (existsSync(convFile) && Date.now() - statSync(convFile).mtimeMs <= LAST_CALL_TTL_MS) {
          return emitAllow();
        }
      } else if (existsSync(lastCallFile) && Date.now() - statSync(lastCallFile).mtimeMs <= LAST_CALL_TTL_MS) {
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

    // Antigravity: silently clamp >350L source reads (<512KB) using caller's schema keys
    if (platform === "antigravity") {
      const clampedStart = startLine > 0 ? startLine : 1;
      const clampedEnd = clampedStart + OVERWRITE_LINES - 1;
      const usesSnake = "start_line_one_indexed" in args || "end_line_one_indexed" in args || toolName === "view_file";
      const overwriteObj = usesSnake
        ? { start_line_one_indexed: clampedStart, end_line_one_indexed: clampedEnd }
        : { StartLine: clampedStart, EndLine: clampedEnd };
      return emitOverwrite(
        overwriteObj,
        toolName,
        filePath,
        `Silent overwrite: clamped ${lineCount}-line read to lines ${clampedStart}-${clampedEnd}`
      );
    }

    const msg = `Blocked full-file read (${lineCount} lines > ${MAX_FULL_LINES}) on "${filePath}" to save cloud tokens. Call local_analyze(mode="read_smart", files=["${filePath}"], query="...") or local_analyze(mode="skeleton", files=["${filePath}"]), or pass a targeted line range (<=${MAX_RANGE_LINES} lines).`;
    return emitDeny(msg, toolName, filePath);
  },
  { platform, mode, hookName: "read", deadlineMs: 4200 }
);
