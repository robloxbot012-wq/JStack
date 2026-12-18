#!/usr/bin/env node
/**
 * Ingestion-Time PostToolUse Local Output Shrinker for Antigravity (overwriteResult).
 *
 * Reads PostToolUse JSON from stdin, extracts raw tool output, and if >2KB:
 *   1. Archives verbatim raw text to state/tool-cache/<sha256-12>.log
 *   2. LRU-prunes state/tool-cache/ (max 100 files / 50MB)
 *   3. Attempts qwen4 compression via runLocalAide (strict <6s Cache-Shield cap)
 *   4. Falls back to deterministicDistill() if LLM unavailable/slow
 *   5. Emits {"overwriteResult": "<distilled + footer>"} to stdout
 *
 * Fail-open: returns {} on any error or when LOCAL_AIDE_DISABLE_POST_COMPRESS === "1".
 */

import crypto from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isTestIsolated, resolveStateDir } from "./runtime-config.mjs";
import { getGuardBypassReason } from "./training-guard.mjs";
import { runLocalAide } from "./local-aide-client.mjs";
import { outputText, runHookMain } from "./hook-common.mjs";

const MAX_CACHE_FILES = 100;
const MAX_CACHE_BYTES = 50 * 1024 * 1024;
const MAX_TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const HOOK_DEADLINE_MS = 8500;

function getToolCacheDir() {
  return process.env.LOCAL_AIDE_TOOL_CACHE_DIR || join(resolveStateDir(), "tool-cache");
}

// Target tools to inspect (lowercased)
const TARGET_TOOLS = new Set([
  "read_file",
  "view_file",
  "read",
  "run_command",
  "shell",
  "bash",
  "grep_search",
  "grep",
  "local_aide",
  "local_run_triage",
  "local_search",
  "local_diff",
  "local_analyze",
  "local_execute",
  "local_agent",
]);

const READ_TOOLS = new Set(["read_file", "view_file", "read"]);

// Paths to skip (internal/skills/docs/brain/artifacts)
const SKIP_PATH_RX =
  /(?:^|\/)(?:SKILL\.md|\.gemini\/|\.cursor\/|\.claude\/|\.codex\/|\.agents\/|brain\/|artifacts\/|state\/tool-cache\/|state\/outputs\/)/i;

// Already-compressed markers
const COMPRESSED_MARKERS = [
  "[Auto-compacted",
  "[Compressed by local-aide",
  "[Full raw output archived",
];

export function isCompressed(text, { ignoreAutoCompacted = false } = {}) {
  const t = String(text || "");
  if (ignoreAutoCompacted) return t.includes("[Compressed by local-aide");
  return COMPRESSED_MARKERS.some((m) => t.includes(m));
}

function shouldSkipPath(filePath) {
  const norm = String(filePath || "").replace(/\\/g, "/");
  return SKIP_PATH_RX.test(norm);
}

function sha256_12(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

function lruPruneToolCache() {
  try {
    const toolCacheDir = getToolCacheDir();
    if (!existsSync(toolCacheDir)) return;
    const entries = [];
    let totalBytes = 0;
    for (const name of readdirSync(toolCacheDir)) {
      if (!name.endsWith(".log")) continue;
      const fullPath = join(toolCacheDir, name);
      try {
        const st = statSync(fullPath);
        if (!st.isFile()) continue;
        entries.push({ fullPath, size: st.size, mtimeMs: st.mtimeMs });
        totalBytes += st.size;
      } catch {}
    }
    if (entries.length <= MAX_CACHE_FILES && totalBytes <= MAX_CACHE_BYTES) return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let remainingCount = entries.length;
    for (const e of entries) {
      if (remainingCount <= MAX_CACHE_FILES && totalBytes <= MAX_CACHE_BYTES) break;
      try { unlinkSync(e.fullPath); } catch {}
      remainingCount--;
      totalBytes -= e.size;
    }
  } catch {}
}

function archiveRaw(rawText) {
  if (isTestIsolated(process.env.LOCAL_AIDE_TOOL_CACHE_DIR)) return null;
  try {
    const toolCacheDir = getToolCacheDir();
    mkdirSync(toolCacheDir, { recursive: true });
    const hash = sha256_12(rawText);
    const archivePath = join(toolCacheDir, `${hash}.log`);
    writeFileSync(archivePath, rawText, "utf8");
    lruPruneToolCache();
    return archivePath;
  } catch {
    return null;
  }
}

function truncateUtf8(str, maxBytes) {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  const suffix = "...";
  const budget = Math.max(0, maxBytes - suffix.length);
  let out = "";
  let bytes = 0;
  for (const ch of str) {
    const b = Buffer.byteLength(ch, "utf8");
    if (bytes + b > budget) break;
    out += ch;
    bytes += b;
  }
  return out + suffix;
}

export function deterministicDistill(rawText, toolName, archivePath, maxChars = 1500) {
  const lines = String(rawText || "").split(/\r?\n/);
  const totalLines = lines.length;

  // First 18 lines
  const head = lines.slice(0, 18);

  // Error/warning/file:line match lines (up to 25)
  const errorRx = /\b(error|warning|fail|exception|traceback|fatal|panic|assert|denied|refused|timeout|crash|segfault|ENOENT|EACCES|EPERM|exit code|return code|status code)\b/i;
  const fileLineRx = /(?:^|\s)([\w./\\-]+\.\w+):(\d+)(?::\d+)?(?:\s|$)/;
  const errorLines = [];
  for (let i = 0; i < lines.length && errorLines.length < 25; i++) {
    const line = lines[i];
    if (errorRx.test(line) || fileLineRx.test(line)) {
      errorLines.push(line);
    }
  }

  // Last 10 lines
  const tail = totalLines > 28 ? lines.slice(-10) : [];

  // Build summary preserving structure
  const parts = [];
  parts.push(`[Deterministic distill of ${toolName} output (${totalLines} lines)]`);
  parts.push("");
  parts.push("--- First 18 lines ---");
  parts.push(...head);

  if (errorLines.length > 0) {
    parts.push("");
    parts.push(`--- Error/warning/file:line matches (${errorLines.length}) ---`);
    parts.push(...errorLines);
  }

  if (tail.length > 0) {
    parts.push("");
    parts.push("--- Last 10 lines ---");
    parts.push(...tail);
  }

  let result = parts.join("\n");

  const limit = Math.max(64, Number(maxChars) || 1500);
  if (result.length > limit) {
    result = result.slice(0, limit - 3) + "...";
  }

  return result;
}

function readTranscriptTail(resolvedPath) {
  const st = statSync(resolvedPath);
  if (st.size <= MAX_TRANSCRIPT_TAIL_BYTES) {
    return readFileSync(resolvedPath, "utf8");
  }
  const fd = openSync(resolvedPath, "r");
  try {
    const buf = Buffer.allocUnsafe(MAX_TRANSCRIPT_TAIL_BYTES);
    const start = Math.max(0, st.size - MAX_TRANSCRIPT_TAIL_BYTES);
    const bytesRead = readSync(fd, buf, 0, buf.length, start);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    const firstNl = text.indexOf("\n");
    return firstNl >= 0 ? text.slice(firstNl + 1) : text;
  } finally {
    closeSync(fd);
  }
}

function extractRawFromTranscript(transcriptPath, toolCallId, stepIdx) {
  try {
    if (!transcriptPath) return null;
    const resolvedPath = resolve(transcriptPath);
    if (!existsSync(resolvedPath)) return null;
    const content = readTranscriptTail(resolvedPath);
    const lines = content.split(/\r?\n/).filter((l) => l.trim());

    // Search from tail for efficiency
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const entry = JSON.parse(lines[i]);

        // Match by toolCallId or stepIdx
        const entryToolCallId =
          entry.toolCallId || entry.tool_call_id || entry.id ||
          entry.toolCall?.id || entry.tool_call?.id;
        const entryStepIdx = entry.stepIdx ?? entry.step_idx;

        const idMatch = toolCallId && entryToolCallId === toolCallId;
        const stepMatch = stepIdx !== undefined && entryStepIdx === stepIdx;

        if (!idMatch && !stepMatch) continue;

        // Extract output from common shapes
        const rawText =
          entry.output ??
          entry.result ??
          entry.content ??
          entry.stdout ??
          entry.toolResult ??
          entry.tool_result ??
          entry.response ??
          entry.data;

        if (rawText !== undefined && rawText !== null) {
          return outputText(rawText);
        }
      } catch {}
    }
  } catch {}
  return null;
}

/**
 * Reusable archive + distill helper shared by post-compress-hook, hooks/jexec.mjs, and local-aide-mcp.mjs.
 * Archives rawText under state/tool-cache/<sha12>.log and returns a distilled summary + footer when > threshold.
 */
export async function distill(
  rawText,
  {
    toolName = "tool",
    thresholdBytes = null,
    capBytes = null,
    noLlm = false,
    ignoreAutoCompacted = false,
    llmTimeoutMs = 4500,
    ttftMs = 3000,
    idleStreamMs = 2500,
  } = {}
) {
  const text = String(rawText ?? "");
  const rawBytes = Buffer.byteLength(text, "utf8");
  if (!text || isCompressed(text, { ignoreAutoCompacted })) {
    return { compressed: false, text, rawBytes, archivePath: null };
  }

  const rawEnvBytes = Number(process.env.LOCAL_AIDE_POST_COMPRESS_BYTES);
  const envThreshold = Number.isFinite(rawEnvBytes) && rawEnvBytes > 0 ? rawEnvBytes : 2048;
  const threshold = Number.isFinite(Number(thresholdBytes)) && Number(thresholdBytes) > 0 ? Number(thresholdBytes) : envThreshold;
  if (rawBytes <= threshold) {
    return { compressed: false, text, rawBytes, archivePath: null };
  }

  const archivePath = archiveRaw(text);
  if (!archivePath) {
    return { compressed: false, text, rawBytes, archivePath: null };
  }

  const rawKB = (rawBytes / 1024).toFixed(1);
  let body = null;
  const skipLlm = Boolean(noLlm) || process.env.LOCAL_AIDE_POST_COMPRESS_NO_LLM === "1" || Boolean(await getGuardBypassReason());

  if (!skipLlm) {
    try {
      const llmResult = await runLocalAide({
        prompt: text.slice(0, 48000),
        systemPrompt:
          "Distill this tool output into <=350 words preserving EVERY exact file path, line number, symbol name, exit code, and error message. Drop boilerplate/noise.",
        timeoutMs: llmTimeoutMs,
        ttftMs,
        idleStreamMs,
        noAutoCompact: true,
        bestEffort: true, // deterministic fallback below; a miss must not trip the breaker or log [FAILED]
        modeOverride: "post-compress",
        summaryOverride: "Auto-compressed " + toolName,
      });

      if (llmResult && !llmResult.isError && llmResult.text) {
        const llmText = String(llmResult.text).trim();
        if (llmText && Buffer.byteLength(llmText, "utf8") < rawBytes) {
          body = llmText;
        }
      }
    } catch {
      // LLM failed, fall through to deterministic
    }
  }

  if (body === null) {
    body = deterministicDistill(text, toolName, archivePath);
  }

  const makeFooter = (bodyStr) => {
    const compKB = (Buffer.byteLength(bodyStr, "utf8") / 1024).toFixed(1);
    return `\n\n[Compressed by local-aide: ${rawKB}KB -> ${compKB}KB; full verbatim output archived at ${archivePath}]`;
  };

  let footer = makeFooter(body);
  const hardCap = Number.isFinite(Number(capBytes)) && Number(capBytes) > 0 ? Number(capBytes) : null;
  if (hardCap !== null && Buffer.byteLength(body + footer, "utf8") > hardCap) {
    const bodyBudget = hardCap - Buffer.byteLength(footer, "utf8");
    if (bodyBudget > 32) {
      body = truncateUtf8(body, bodyBudget);
      footer = makeFooter(body);
      // Re-clamp once in case compKB digits changed
      const excess = Buffer.byteLength(body + footer, "utf8") - hardCap;
      if (excess > 0) {
        body = truncateUtf8(body, Math.max(16, Buffer.byteLength(body, "utf8") - excess));
        footer = makeFooter(body);
      }
    }
  }

  const combined = body + footer;
  return {
    compressed: true,
    text: combined,
    distilled: body,
    rawBytes,
    compBytes: Buffer.byteLength(combined, "utf8"),
    archivePath,
  };
}

async function processEvent(ev) {
  if (process.env.LOCAL_AIDE_DISABLE_POST_COMPRESS === "1") {
    return null;
  }

  const rawToolName = ev.toolName;
  const mcpMatch = rawToolName.match(/(local_(?:aide|run_triage|search|diff|analyze|execute|agent))$/i);
  const toolName = mcpMatch ? mcpMatch[1].toLowerCase() : rawToolName.toLowerCase();

  if (!TARGET_TOOLS.has(toolName)) {
    return null;
  }

  const args = ev.input || {};
  const filePath = String(
    args.Path || args.AbsolutePath || args.path || args.file_path ||
    args.target_file || args.dir || args.directory || ""
  );
  if (filePath && shouldSkipPath(filePath)) {
    return null;
  }

  // Never compress short read slices or short full files (<=120 lines) so edit_file gets exact verbatim lines
  if (READ_TOOLS.has(toolName) && !process.env.LOCAL_AIDE_POST_COMPRESS_BYTES) {
    const sLine = Number(args.StartLine ?? args.start_line_one_indexed ?? args.offset ?? 0);
    const eLine = Number(args.EndLine ?? args.end_line_one_indexed ?? 0);
    const lim = Number(args.limit ?? 0);
    if ((sLine > 0 && eLine >= sLine && eLine - sLine + 1 <= 120) || (lim > 0 && lim <= 120)) {
      return null;
    }
  }

  let rawText = null;
  if (ev.transcriptPath) {
    const stepIdx = ev.raw.stepIdx ?? ev.raw.step_idx;
    rawText = extractRawFromTranscript(ev.transcriptPath, ev.toolUseId, stepIdx);
  }
  if (rawText === null) {
    rawText = ev.output;
  }
  if (rawText === null || rawText === "") {
    return null;
  }

  if (READ_TOOLS.has(toolName) && !process.env.LOCAL_AIDE_POST_COMPRESS_BYTES) {
    const rawLines = rawText.replace(/\r?\n$/, "").split(/\r?\n/);
    const maxLineLen = rawLines.reduce((m, l) => (l.length > m ? l.length : m), 0);
    if (rawLines.length >= 2 && rawLines.length <= 120 && maxLineLen <= 500 && Buffer.byteLength(rawText, "utf8") <= 16384) {
      return null;
    }
  }

  const res = await distill(rawText, { toolName });
  return res.compressed ? res.text : null;
}

const isMain = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runHookMain(
    async (ev, { allow, rewriteOutput }) => {
      const compressed = await processEvent(ev);
      if (compressed) return rewriteOutput(compressed);
      return allow();
    },
    { defaultEvent: "post_tool", hookName: "post-compress", deadlineMs: HOOK_DEADLINE_MS }
  );
}