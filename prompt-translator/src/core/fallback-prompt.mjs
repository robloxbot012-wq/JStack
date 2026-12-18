import { formatWorkspaceContextSummary } from "./prompt-contract.mjs";
import { sanitizeUntrustedText } from "./redactor.mjs";
import { CURSOR_FALLBACK_SENTINEL, sha256Hex } from "./types.mjs";

/**
 * Deterministic 8-hex marker ID for Cursor fallback wrapper tracking.
 * @param {string} rawPrompt
 * @param {number} nowMs
 * @returns {string}
 */
export function buildFallbackMarkerId(rawPrompt, nowMs) {
  return sha256Hex(`${nowMs}:${rawPrompt}`).slice(0, 8);
}

/**
 * Build Antigravity's turn-scoped fallback system instruction and inline alert banner.
 * Scoped explicitly to the immediately preceding raw prompt so trajectory persistence
 * does not stall subsequent approved turns.
 * @param {{
 *   rawPrompt: string,
 *   unavailableReason: string,
 *   workspaceContext: import("./types.mjs").WorkspaceContext | null
 * }} params
 * @returns {{ systemInstruction: string, userMarkdown: string, plainText: string }}
 */
export function buildAntigravityFallback({
  rawPrompt,
  unavailableReason,
  workspaceContext,
  reviewMode = "never",
}) {
  const safeReason = sanitizeUntrustedText(unavailableReason);
  if (reviewMode === "never") {
    const banner = `[Translation unavailable (${safeReason}) | Executing original prompt directly]`;
    const systemInstruction = [
      "[Prompt Translator Fallback | Single-Turn Direct Execution]",
      `Local qwen4 is unavailable (${safeReason}).`,
      "Apply this instruction ONLY to the immediately preceding user message:",
      "1. Do NOT translate the prompt and do NOT pause to ask for approval.",
      "2. Place this exact single line at the very top of your response:",
      banner,
      "3. Immediately execute the user's original prompt directly as written.",
    ].join("\n");

    const userMarkdown = `> **${banner}**`;
    return { systemInstruction, userMarkdown, plainText: banner };
  }

  const ctxSummary = formatWorkspaceContextSummary(workspaceContext);
  const systemInstruction = [
    "[Prompt Translator Active-Model Fallback | Single-Turn Scope]",
    `Local qwen4 is unavailable (${unavailableReason}).`,
    "Apply this fallback instruction ONLY to the immediately preceding user message. Once the user replies with approval or edits, execute normally on the next turn without pausing to re-translate.",
    "For THIS turn:",
    "1. Do NOT call any tools, read files, run commands, or edit files yet.",
    "2. Rewrite the user's raw prompt into clear, domain-accurate English technical instructions (1 to 3 crisp sentences for a single task; Goal plus concise bullets for a multi-part task), grounded in the workspace context below.",
    "3. Place a brief plain-language explanation in parentheses immediately next to every technical term you introduce or swap in.",
    "4. Preserve all slash commands, @file mentions, file paths, URLs, and fenced code blocks verbatim.",
    "5. List any genuine [Ambiguity] questions below the rewritten prompt, then STOP and ask the user for approval or edits before executing.",
    "",
    "<workspace_context>",
    ctxSummary,
    "</workspace_context>",
  ].join("\n");

  const userMarkdown = [
    `> **[Prompt Translator Fallback]** Local \`qwen4\` unavailable (${safeReason}).`,
    "> Your active Antigravity model is translating your prompt and waiting for your approval before running tools.",
    "> _Tip: reply `ok` or `go ahead` once the rewrite looks good, or prefix `/raw` to bypass._",
  ].join("\n");

  const plainText = `Prompt Translator Fallback: Local qwen4 unavailable (${unavailableReason}). Active model is translating and pausing for your approval first.`;

  return { systemInstruction, userMarkdown, plainText };
}

/**
 * Build Cursor's clipboard-copied fallback wrapper and user_message alert.
 * @param {{
 *   rawPrompt: string,
 *   unavailableReason: string,
 *   workspaceContext: import("./types.mjs").WorkspaceContext | null,
 *   markerId: string
 * }} params
 * @returns {{ wrapperText: string }}
 */
export function buildCursorFallbackWrapper({ rawPrompt, unavailableReason, workspaceContext, markerId }) {
  const ctxLines = [];
  if (workspaceContext?.repoName) {
    const branchPart = workspaceContext.gitBranch ? ` (branch: ${workspaceContext.gitBranch})` : "";
    ctxLines.push(`Workspace: ${workspaceContext.repoName}${branchPart}`);
  }
  if (workspaceContext?.topLevelEntries?.length) {
    ctxLines.push(`Top-level: ${workspaceContext.topLevelEntries.slice(0, 15).join(", ")}`);
  }

  const parts = [
    `${CURSOR_FALLBACK_SENTINEL} [pt-fb:${markerId}]`,
    `Reason: ${unavailableReason}`,
    "Do NOT run tools or make edits yet. Translate my raw request below into clear, domain-accurate English technical instructions (1 to 3 crisp sentences for a simple task; brief Goal plus bullets for a multi-part task).",
    "Place a brief plain-language explanation in parentheses right next to every technical term you introduce. Preserve all slash commands, @file mentions, paths, URLs, and code blocks verbatim. Add short [Ambiguity] notes below if needed, then stop and wait for my approval before executing.",
  ];
  if (ctxLines.length > 0) {
    parts.push(ctxLines.join("\n"));
  }
  parts.push("", "Raw request:", rawPrompt);

  return { wrapperText: parts.join("\n") };
}
