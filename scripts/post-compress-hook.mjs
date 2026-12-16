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
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { STATE_DIR } from "./runtime-config.mjs";
import { getGuardBypassReason } from "./training-guard.mjs";
import { runLocalAide } from "./local-aide-client.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TOOL_CACHE_DIR = join(STATE_DIR, "tool-cache");
const MAX_CACHE_FILES = 100;
const MAX_CACHE_BYTES = 50 * 1024 * 1024;

// Target tools to inspect
const TARGET_TOOLS = new Set([
  "read_file",
  "view_file",
  "run_command",
  "grep_search",
  "local_aide",
  "local_run_triage",
  "local_search",
  "local_diff",
  "local_analyze",
  "local_execute",
]);

// Paths to skip (internal/skills/docs/brain/artifacts)
const SKIP_PATH_RX =
  /(?:^|\/)(?:SKILL\.md|\.gemini\/|\.cursor\/|\.agents\/|brain\/|artifacts\/|state\/tool-cache\/|state\/outputs\/)/i;

// Already-compressed markers
const COMPRESSED_MARKERS = [
  "[Auto-compacted",
  "[Compressed by local-aide",
  "[Full raw output archived",
];

function isCompressed(text) {
  const t = String(text || "");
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
    if (!existsSync(TOOL_CACHE_DIR)) return;
    const entries = [];
    let totalBytes = 0;
    for (const name of readdirSync(TOOL_CACHE_DIR)) {
      if (!name.endsWith(".log")) continue;
      const fullPath = join(TOOL_CACHE_DIR, name);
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
  try {
    mkdirSync(TOOL_CACHE_DIR, { recursive: true });
    const hash = sha256_12(rawText);
    const archivePath = join(TOOL_CACHE_DIR, `${hash}.log`);
    writeFileSync(archivePath, rawText, "utf8");
    lruPruneToolCache();
    return archivePath;
  } catch {
    return null;
  }
}

function deterministicDistill(rawText, toolName, archivePath) {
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

  // Cap at <= 1500 chars
  if (result.length > 1500) {
    result = result.slice(0, 1497) + "...";
  }

  return result;
}

function extractRawFromTranscript(transcriptPath, toolCallId, stepIdx) {
  try {
    if (!transcriptPath) return null;
    // Resolve relative paths to absolute
    const resolvedPath = resolve(transcriptPath);
    if (!existsSync(resolvedPath)) return null;
    const content = readFileSync(resolvedPath, "utf8");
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
          return String(rawText);
        }
      } catch {}
    }
  } catch {}
  return null;
}

function extractRawFromPayload(payload) {
  // Direct result in payload (for tests)
  const direct =
    payload.toolResult ??
    payload.result ??
    payload.output ??
    payload.content ??
    payload.stdout;
  if (direct !== undefined && direct !== null) {
    return String(direct);
  }
  return null;
}

async function processPayload(payload) {
  // Fail-open on disable flag
  if (process.env.LOCAL_AIDE_DISABLE_POST_COMPRESS === "1") {
    return {};
  }

  const toolCall = payload.toolCall || payload.tool_call || {};
  const rawToolName = String(toolCall.name || payload.tool_name || "");
  const mcpMatch = rawToolName.match(/(local_(?:aide|run_triage|search|diff|analyze|execute))$/i);
  const toolName = mcpMatch ? mcpMatch[1].toLowerCase() : rawToolName;

  // Skip non-target tools
  if (!TARGET_TOOLS.has(toolName)) {
    return {};
  }

  // Skip internal/skills/docs/brain/artifacts paths
  const args = toolCall.args || payload.tool_input || payload.input || {};
  const filePath = String(
    args.Path || args.AbsolutePath || args.path || args.file_path ||
    args.target_file || args.dir || args.directory || ""
  );
  if (filePath && shouldSkipPath(filePath)) {
    return {};
  }

  // Never compress narrow surgical read_file/view_file slices (<=120 lines) so edit_file gets exact verbatim lines
  if ((toolName === "read_file" || toolName === "view_file") && !process.env.LOCAL_AIDE_POST_COMPRESS_BYTES) {
    const sLine = Number(args.StartLine ?? args.start_line_one_indexed ?? args.offset ?? 0);
    const eLine = Number(args.EndLine ?? args.end_line_one_indexed ?? 0);
    const lim = Number(args.limit ?? 0);
    if ((sLine > 0 && eLine >= sLine && eLine - sLine + 1 <= 120) || (lim > 0 && lim <= 120)) {
      return {};
    }
  }

  // Extract raw text
  let rawText = null;

  // Try transcriptPath first
  const transcriptPath = payload.transcriptPath || payload.transcript_path;
  if (transcriptPath) {
    const toolCallId = toolCall.id || payload.toolCallId || payload.tool_call_id;
    const stepIdx = payload.stepIdx ?? payload.step_idx;
    rawText = extractRawFromTranscript(transcriptPath, toolCallId, stepIdx);
  }

  // Fallback to direct payload fields
  if (rawText === null) {
    rawText = extractRawFromPayload(payload);
  }

  // If no raw text found, fail open
  if (rawText === null || rawText === "") {
    return {};
  }

  // Check if already compressed
  if (isCompressed(rawText)) {
    return {};
  }

  // Check size threshold
  const thresholdBytes = Number(process.env.LOCAL_AIDE_POST_COMPRESS_BYTES || 2048);
  const rawBytes = Buffer.byteLength(rawText, "utf8");
  if (rawBytes <= thresholdBytes) {
    return {};
  }

  // Archive verbatim raw text
  const archivePath = archiveRaw(rawText);
  if (!archivePath) {
    // Can't archive, fail open
    return {};
  }

  const rawKB = (rawBytes / 1024).toFixed(1);

  // Build footer
  const footer = `\n\n[Compressed by local-aide: ${rawKB}KB -> ; full verbatim output archived at ${archivePath}]`;

  // Try LLM compression unless bypassed or disabled
  let distilled = null;
  const guardBypass = await getGuardBypassReason();
  const noLlm = process.env.LOCAL_AIDE_POST_COMPRESS_NO_LLM === "1";

  if (!guardBypass && !noLlm) {
    try {
      const llmResult = await runLocalAide({
        prompt: rawText.slice(0, 48000),
        systemPrompt:
          "Distill this tool output into <=350 words preserving EVERY exact file path, line number, symbol name, exit code, and error message. Drop boilerplate/noise.",
        timeoutMs: 6000,
        ttftMs: 4000,
        idleStreamMs: 3000,
        noAutoCompact: true,
        bestEffort: true, // deterministic fallback below; a miss must not trip the breaker or log [FAILED]
        modeOverride: "post-compress",
        summaryOverride: "Auto-compressed " + toolName,
      });

      if (llmResult && !llmResult.isError && llmResult.text) {
        const llmText = String(llmResult.text).trim();
        const llmBytes = Buffer.byteLength(llmText, "utf8");
        // Use LLM output only if shorter than raw text
        if (llmBytes < rawBytes) {
          distilled = llmText;
        }
      }
    } catch {
      // LLM failed, fall through to deterministic
    }
  }

  // Fallback to deterministic distill
  if (distilled === null) {
    distilled = deterministicDistill(rawText, toolName, archivePath);
  }

  // Update footer with actual compressed size
  const compKB = (Buffer.byteLength(distilled, "utf8") / 1024).toFixed(1);
  const finalFooter = `\n\n[Compressed by local-aide: ${rawKB}KB -> ${compKB}KB; full verbatim output archived at ${archivePath}]`;

  const overwriteResult = distilled + finalFooter;

  return { overwriteResult };
}

// Main: read stdin, process, emit result
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (raw += chunk));
process.stdin.on("end", async () => {
  try {
    const payload = JSON.parse(raw || "{}");
    const result = await processPayload(payload);
    if (result && Object.keys(result).length > 0) {
      process.stdout.write(JSON.stringify(result));
    }
    // If empty {}, emit nothing (fail open)
  } catch {
    // Fail open on any parse/processing error
  }
});