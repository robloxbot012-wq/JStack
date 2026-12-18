import { extname } from "node:path";
import { isOllamaReachable } from "./runtime-config.mjs";
import { getGuardBypassReason } from "./training-guard.mjs";
import { checkAndRecordOptout, runHookMain } from "./hook-common.mjs";

const LARGE_WRITE_LINES = 60;
const LARGE_EDIT_LINES = 40;
const LARGE_EDIT_HUNKS = 2;

const EDIT_TOOLS_RX = /^(edit_file|StrReplace|Edit|MultiEdit|EditNotebook|NotebookEdit|replace_file_content|multi_replace_file_content|apply_patch)$/i;
const DOC_OR_CONFIG_EXTS = new Set([
  ".md", ".mdc", ".txt", ".json", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".env", ".gitignore", ".dockerignore"
]);

function countLines(text) {
  const s = String(text ?? "");
  return s ? s.replace(/\r?\n$/, "").split(/\r?\n/).length : 0;
}

function measureEditSize(args) {
  const chunks = args.Edits || args.ReplacementChunks || args.edits;
  if (Array.isArray(chunks) && chunks.length > 0) {
    let lines = 0;
    for (const c of chunks) {
      lines += countLines(c?.Replacement ?? c?.ReplacementContent ?? c?.replacement ?? c?.new_string ?? "");
    }
    return { hunks: chunks.length, lines };
  }
  const rep = args.Replacement ?? args.ReplacementContent ?? args.new_string ?? args.replacement ?? args.new_str ?? args.patch ?? "";
  return { hunks: rep ? 1 : 0, lines: countLines(rep) };
}

runHookMain(
  async (ev, { allow: emitAllow, deny: emitDeny }) => {
    if (checkAndRecordOptout(ev)) return emitAllow();
    if (await getGuardBypassReason()) return emitAllow();

    const toolName = ev.toolName || "write_file";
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

    if (EDIT_TOOLS_RX.test(toolName)) {
      const { hunks, lines } = measureEditSize(args);
      if (hunks <= LARGE_EDIT_HUNKS && lines <= LARGE_EDIT_LINES) return emitAllow();
      if (!(await isOllamaReachable())) return emitAllow();
      const reason = hunks > LARGE_EDIT_HUNKS
        ? `${hunks} edit hunks > ${LARGE_EDIT_HUNKS}`
        : `${lines} replacement lines > ${LARGE_EDIT_LINES}`;
      return emitDeny(
        `Blocked large source edit (${reason}) on "${filePath}". Offload to local_execute(mode="apply_patch", edits=[...], syntaxCheck=true) or local_execute(mode="edit_file", path="${filePath}", instruction="...") so local qwen4-35b-a3b:iq4xs applies it with zero cloud output tokens (small surgical edits <=${LARGE_EDIT_LINES} lines & <=${LARGE_EDIT_HUNKS} hunks remain allowed directly).`,
        toolName,
        filePath
      );
    }

    const writeContent = String(args.Content ?? args.CodeContent ?? args.content ?? args.contents ?? "");
    const writeLineCount = countLines(writeContent);
    if (writeLineCount <= LARGE_WRITE_LINES) return emitAllow();

    if (!(await isOllamaReachable())) return emitAllow();

    const msg = `Blocked large new source write (${writeLineCount} lines > ${LARGE_WRITE_LINES}) on "${filePath}". Use local_execute(mode="write_file", path="${filePath}", instruction="...", contextFiles=[...]) or local_execute(mode="apply_patch", edits=[...]) so local qwen4-35b-a3b:iq4xs authors it directly on disk with zero cloud output tokens.`;
    return emitDeny(msg, toolName, filePath);
  },
  { hookName: "write", deadlineMs: 4200 }
);
