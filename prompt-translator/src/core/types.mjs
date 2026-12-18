import { createHash } from "node:crypto";

export const SCHEMA_VERSION = 1;
export const DEFAULT_MODEL = "qwen4-35b-a3b:iq4xs";
export const DEFAULT_OLLAMA_PORT = 11434;
export const DEFAULT_MONITOR_PORT = 11435;
export const DEFAULT_LAN_HOSTS = Object.freeze([
  "127.0.0.1",
  "192.168.137.1",
  "192.168.1.29",
]);

export const DEFAULT_PENDING_TTL_MS = 600_000;
export const DEFAULT_CONTEXT_BUDGET_MS = 300;
export const DEFAULT_CONTEXT_MAX_CHARS = 2500;
export const DEFAULT_OLLAMA_TIMEOUT_MS = 28_000;
export const DEFAULT_OLLAMA_CONNECT_MS = 3_000;
export const DEFAULT_OLLAMA_STALL_MS = 12_000;
export const DEFAULT_AUTO_APPLY_MAX_WORDS = 50;
export const DEFAULT_CB_FAILURE_THRESHOLD = 3;
export const DEFAULT_CB_COOLDOWN_MS = 60_000;
export const DEFAULT_CB_PROBE_LEASE_MS = 32_000;
export const DEFAULT_MIN_RETRY_BUDGET_MS = 4_000;
export const DEFAULT_MIN_ATTEMPT_BUDGET_MS = 1_500;
export const DEFAULT_METRICS_MAX_BYTES = 512 * 1024;
export const DEFAULT_METRICS_KEEP_LINES = 500;

export const CURSOR_FALLBACK_SENTINEL = "[Prompt Translator Fallback | Local qwen4 unavailable]";
export const CURSOR_HOOK_MARKER = "--prompt-translator-hook";

/**
 * Compute lowercase hex SHA-256 of a string.
 * @param {string} value
 * @returns {string}
 */
export function sha256Hex(value) {
  return createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

/**
 * Compute prefixed sha256 digest string.
 * @param {string} value
 * @returns {string}
 */
export function sha256Tag(value) {
  return `sha256:${sha256Hex(value)}`;
}

/**
 * Normalize an invocation number safely across omitted protojson defaults.
 * @param {unknown} raw
 * @returns {number}
 */
export function normalizeInvocationNum(raw) {
  if (raw === undefined || raw === null || raw === "") return 0;
  const num = Number(raw);
  return Number.isFinite(num) ? num : 0;
}

/**
 * @typedef {"antigravity" | "cursor" | "claude" | "codex" | "cli"} EditorKind
 */

/**
 * Editors whose turn hook injects text straight into the model context (Antigravity
 * PreInvocation, Claude Code / Codex UserPromptSubmit additionalContext). They share the
 * fallback-then-approve flow. Cursor cannot inject, so it hands off through MCP instead.
 */
export const CONTEXT_INJECTING_EDITORS = Object.freeze(new Set(["antigravity", "claude", "codex"]));

/**
 * @typedef {Object} HookRequest
 * @property {EditorKind} editor
 * @property {string | null} conversationId
 * @property {string | null} workspaceRoot
 * @property {string | null} cwd
 * @property {string} rawPrompt
 * @property {number} invocationNum
 * @property {string | null} modelName
 * @property {boolean} [forceTranslate]
 */

/**
 * @typedef {Object} ParsedPrompt
 * @property {string} raw
 * @property {string} trimmed
 * @property {boolean} hasRawPrefix
 * @property {string[]} leadingSlashCommands
 * @property {string[]} inlineSlashCommands
 * @property {string[]} atFileMentions
 * @property {string[]} filePaths
 * @property {string[]} urls
 * @property {Array<{ index: number, raw: string }>} fencedCodeBlocks
 * @property {Array<{ index: number, raw: string }>} inlineCodeSpans
 * @property {string} promptWithCodePlaceholders
 * @property {string} naturalText
 * @property {number} naturalWordCount
 * @property {boolean} isPureSlashCommandOnly
 * @property {boolean} isShortConfirmation
 * @property {{ detected: boolean, markerId: string | null }} cursorFallbackWrapper
 */

/**
 * @typedef {"translation" | "cursor_fallback_wrapper" | "cursor_auto_handoff" | "antigravity_fallback_awaiting_approval"} PendingKind
 */

/**
 * @typedef {Object} PendingRecord
 * @property {1} schemaVersion
 * @property {string} id
 * @property {PendingKind} kind
 * @property {Exclude<EditorKind, "cli">} editor
 * @property {string | null} convKey
 * @property {string | null} wsKey
 * @property {number} createdAtMs
 * @property {number} expiresAtMs
 * @property {string} rawPrompt
 * @property {string} rawPromptHash
 * @property {string} rewrittenPrompt
 * @property {string} rewrittenPromptHash
 * @property {string} rewrittenWithoutExplanations
 * @property {string | null} fallbackMarkerId
 */

/**
 * @typedef {(
 *   | {
 *       action: "pass_through",
 *       reason:
 *         | "non_zero_invocation"
 *         | "disabled"
 *         | "empty_prompt"
 *         | "manual_raw_bypass"
 *         | "cursor_fallback_wrapper_approved"
 *         | "cursor_fallback_wrapper_sentinel"
 *         | "antigravity_fallback_approval_turn"
 *         | "pending_approval_matched"
 *         | "pure_slash_command"
 *         | "short_or_confirmation",
 *       matchedRecord: PendingRecord | null,
 *       matchMode: string | null
 *     }
 *   | {
 *       action: "translate",
 *       reason: "forced_cli" | "over_15_words" | "normal_4_to_15_words"
 *     }
 * )} GateDecision
 */

/**
 * @typedef {Object} WorkspaceContext
 * @property {string | null} workspaceRoot
 * @property {string | null} repoName
 * @property {string | null} gitBranch
 * @property {string[]} gitStatusShort
 * @property {string[]} topLevelEntries
 * @property {string | null} manifestHint
 * @property {"GRAPH_REPORT.md" | "README.md" | null} overviewSource
 * @property {string | null} overviewExcerpt
 * @property {Array<{ mention: string, resolvedPath: string, excerpt: string, truncated: boolean }>} referencedFiles
 * @property {string[]} observedPaths
 * @property {number} elapsedMs
 * @property {boolean} budgetTruncated
 */

/**
 * @typedef {Object} TranslationResult
 * @property {"concise" | "structured"} style
 * @property {boolean} needsTranslation
 * @property {boolean} needsUserReview
 * @property {string} reviewReason
 * @property {string} rewrittenPrompt
 * @property {string} rewrittenWithoutExplanations
 * @property {Array<{ term: string, explanation: string }>} introducedTerms
 * @property {string[]} ambiguities
 * @property {string[]} repairNotes
 * @property {boolean} unchanged
 */

/**
 * @typedef {Object} ClipboardResult
 * @property {boolean} ok
 * @property {string} method
 * @property {string | null} error
 */

/**
 * @typedef {(
 *   | { kind: "pass_through", reason: string }
 *   | {
 *       kind: "auto_apply_translation",
 *       translation: TranslationResult,
 *       systemInstruction: string,
 *       previewMarkdown: string,
 *       previewPlainText: string,
 *       model: string,
 *       endpointMode: string,
 *       latencyMs: number
 *     }
 *   | {
 *       kind: "pause_with_preview",
 *       translation: TranslationResult,
 *       clipboard: ClipboardResult,
 *       previewMarkdown: string,
 *       previewPlainText: string,
 *       model: string,
 *       endpointMode: string,
 *       latencyMs: number
 *     }
 *   | {
 *       kind: "fallback_active_model",
 *       unavailableCode: string,
 *       unavailableReason: string,
 *       workspaceSummary: string,
 *       systemInstruction: string | null,
 *       userMarkdown: string,
 *       plainText: string,
 *       clipboard: ClipboardResult | null,
 *       wrapperText: string | null
 *     }
 * )} HookAction
 */
