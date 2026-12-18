import { existsSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { isOllamaReachable, resolveStateDir } from "./runtime-config.mjs";
import { getGuardBypassReason } from "./training-guard.mjs";
import { checkAndRecordOptout, runHookMain, sessionKey } from "./hook-common.mjs";

const MAX_AGE_MS = 15 * 60 * 1000;
const LARGE_WRITE_LINES = 150;

const EDIT_TOOLS_RX = /^(edit_file|StrReplace|Edit|MultiEdit|EditNotebook|NotebookEdit|replace_file_content|multi_replace_file_content|apply_patch)$/i;
const DOC_OR_CONFIG_EXTS = new Set([
  ".md", ".mdc", ".txt", ".json", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".env", ".gitignore", ".dockerignore"
]);

function hasRecentLocalCall(convKey) {
  const stateDir = resolveStateDir();
  const now = Date.now();
  if (convKey) {
    for (const suffix of [".llm", ".call"]) {
      const p = join(stateDir, "sessions", convKey + suffix);
      if (existsSync(p) && now - statSync(p).mtimeMs <= MAX_AGE_MS) return true;
    }
  }
  for (const globalFile of [join(stateDir, "last-llm-call.txt"), join(stateDir, "last-call.txt")]) {
    if (existsSync(globalFile) && now - statSync(globalFile).mtimeMs <= MAX_AGE_MS) return true;
  }
  return false;
}

runHookMain(
  async (ev, { allow: emitAllow, deny: emitDeny }) => {
    if (checkAndRecordOptout(ev)) return emitAllow();
    if (await getGuardBypassReason()) return emitAllow();

    const toolName = ev.toolName;
    if (EDIT_TOOLS_RX.test(toolName)) return emitAllow();

    const args = ev.input || ev.raw;
    const filePath = String(
      args.Path || args.TargetFile || args.path || args.file_path || args.target_file || ""
    ).replace(/\\/g, "/");

    const isExemptPath =
      /(^|\/)\.?local-aide\/scripts\/(guard-[^/]+\.mjs|post-compress-hook\.mjs|local-macros\.mjs|training-guard\.mjs|track-local-call\.mjs|circuit-breaker\.mjs|hook-audit\.mjs|hook-common\.mjs|patch-utils\.mjs|runtime-config\.mjs|doctor\.mjs|sync-to-nas\.mjs|install-config\.mjs)$/i.test(filePath) ||
      /(^|\/)(?:users|home|root)\/[^/]+\/(\.gemini|\.cursor|\.claude|\.codex|\.agents)\//i.test(filePath) ||
      /(^|\/)(skills|rules|agents|brain|artifacts|docs|notes)\//i.test(filePath);
    if (isExemptPath) return emitAllow();

    const ext = extname(filePath).toLowerCase();
    if (DOC_OR_CONFIG_EXTS.has(ext)) return emitAllow();

    const writeContent = String(args.Content ?? args.CodeContent ?? args.content ?? args.contents ?? "");
    const writeLineCount = writeContent ? writeContent.replace(/\r?\n$/, "").split(/\r?\n/).length : 0;
    if (writeLineCount <= LARGE_WRITE_LINES) return emitAllow();

    if (hasRecentLocalCall(sessionKey(ev))) return emitAllow();

    if (!(await isOllamaReachable())) return emitAllow();

    const msg = `Blocked large new source write (${writeLineCount} lines > ${LARGE_WRITE_LINES}) on "${filePath}" without local offloading. Use local_execute(mode="write_file", path="${filePath}", instruction="...", contextFiles=[...]) or local_execute(mode="apply_patch", edits=[...]) so qwen4-35b-a3b:iq4xs authors it directly on disk with zero cloud output tokens (legacy local_write_file / local_agent also supported).`;
    return emitDeny(msg, toolName || "write_file", filePath);
  },
  { hookName: "write", deadlineMs: 4200 }
);
