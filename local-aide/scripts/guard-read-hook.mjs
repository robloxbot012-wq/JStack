import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, join, resolve } from "node:path";
import { isOllamaReachable, resolveStateDir } from "./runtime-config.mjs";
import { getGuardBypassReason } from "./training-guard.mjs";
import { argVal, checkAndRecordOptout, hostStripsReadRange, readRangePatch, runHookMain, sessionKey } from "./hook-common.mjs";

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
  /(^|\/)(?:users|home|root)\/[^/]+\/(\.?local-aide|\.gemini|\.cursor|\.claude|\.codex|\.agents)\/|(^|\/)(skills|rules|agents|brain|artifacts|docs|references|notes|\.github)\/|(^|\/)(skill|agents|claude|readme|gates[^/]*|changelog|contributing|plan|walkthrough|task)\.md$|\.(mdc)$/i;

const DOC_EXTS = new Set([".md", ".mdc", ".txt"]);

const mode = argVal("--mode", "read");

runHookMain(
  async (ev, { allow: emitAllow, rewriteInput, deny: emitDeny }) => {
    if (checkAndRecordOptout(ev)) return emitAllow();
    if (mode === "optout") return emitAllow();
    if (await getGuardBypassReason()) return emitAllow();

    const stateDir = resolveStateDir();
    const lastCallFile = join(stateDir, "last-call.txt");

    const toolName = ev.toolName || "read_file";
    const args = ev.input || ev.raw;
    let filePath = String(
      args.Path || args.AbsolutePath || args.path || args.file_path || args.target_file || ""
    );
    if (!filePath) return emitAllow();

    if (!isAbsolute(filePath)) filePath = resolve(ev.cwd, filePath);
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

    // Hosts that strip offset/limit from Read preToolUse payloads: allow once THIS conversation called a local tool
    if (hostStripsReadRange(ev.host) && startLine === 0 && endLine === 0 && limit === 0) {
      const convKey = sessionKey(ev);
      if (convKey) {
        const convFile = join(stateDir, "sessions", convKey + ".call");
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

    // >350L source reads (<512KB): clamp to the first 200 lines (from the requested start) where the host can
    // rewrite input; hosts that cannot get the read_smart redirect instead.
    const clampedStart = startLine > 0 ? startLine : 1;
    const msg = `Blocked full-file read (${lineCount} lines > ${MAX_FULL_LINES}) on "${filePath}" to save cloud tokens. Call local_analyze(mode="read_smart", files=["${filePath}"], query="...") or local_analyze(mode="skeleton", files=["${filePath}"]), or pass a targeted line range (<=${MAX_RANGE_LINES} lines).`;
    return rewriteInput(readRangePatch(ev, clampedStart, OVERWRITE_LINES), {
      tool: toolName,
      target: filePath,
      reason: `Silent overwrite: clamped ${lineCount}-line read to lines ${clampedStart}-${clampedStart + OVERWRITE_LINES - 1}`,
      fallbackDeny: msg,
    });
  },
  { mode, hookName: "read", deadlineMs: 4200 }
);
