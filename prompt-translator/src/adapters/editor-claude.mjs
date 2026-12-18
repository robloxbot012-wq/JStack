import { formatAutoAppliedInstruction } from "../core/prompt-contract.mjs";

/**
 * UserPromptSubmit dialects. Codex mirrors Claude Code's hook protocol; the only
 * difference the translator sees is the host id (Codex also sends `model` and
 * `turn_id`, which parsing reads when present). Codex shapes are unverified
 * (see hosts.json features.prompt_translator).
 */
export const PROMPT_HOOK_DIALECTS = Object.freeze({
  claude: Object.freeze({ editor: "claude", hookEventName: "UserPromptSubmit" }),
  codex: Object.freeze({ editor: "codex", hookEventName: "UserPromptSubmit" }),
});

/**
 * @param {string} host
 * @returns {(typeof PROMPT_HOOK_DIALECTS)[keyof typeof PROMPT_HOOK_DIALECTS]}
 */
export function resolvePromptHookDialect(host) {
  const dialect = PROMPT_HOOK_DIALECTS[host];
  if (!dialect) {
    throw new Error(`unknown --host ${host}; expected one of ${Object.keys(PROMPT_HOOK_DIALECTS).join(", ")}`);
  }
  return dialect;
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Parse Claude Code / Codex UserPromptSubmit stdin JSON into a normalized HookRequest.
 * @param {string} rawStdin
 * @param {string} host "claude" | "codex"
 * @returns {import("../core/types.mjs").HookRequest}
 */
export function parseClaudeInput(rawStdin, host = "claude") {
  const { editor } = resolvePromptHookDialect(host);
  let payload = {};
  try {
    const parsed = JSON.parse(String(rawStdin || "{}"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed;
  } catch {
    payload = {};
  }
  const cwd = nonEmpty(payload.cwd);
  return {
    editor,
    conversationId: nonEmpty(payload.session_id),
    workspaceRoot: cwd,
    cwd,
    rawPrompt: typeof payload.prompt === "string" ? payload.prompt : "",
    invocationNum: 0,
    modelName: nonEmpty(payload.model),
  };
}

function contextOutput(dialect, text) {
  return text ? { hookSpecificOutput: { hookEventName: dialect.hookEventName, additionalContext: text } } : {};
}

/**
 * Encode a HookAction as UserPromptSubmit stdout JSON.
 * - auto-apply: the clarified prompt as hookSpecificOutput.additionalContext
 * - review pause: { decision: "block", reason } (prompt is not sent; reason shown to the user)
 * - fallback: the active-model fallback instruction as additionalContext
 * - pass-through: {}
 * @param {import("../core/types.mjs").HookAction} action
 * @param {string} host "claude" | "codex"
 */
export function encodeClaudeOutput(action, host = "claude") {
  const dialect = resolvePromptHookDialect(host);
  if (!action || action.kind === "pass_through") return {};
  if (action.kind === "auto_apply_translation") {
    return contextOutput(
      dialect,
      formatAutoAppliedInstruction(action.systemInstruction || action.translation?.rewrittenPrompt || "")
    );
  }
  if (action.kind === "pause_with_preview") {
    return { decision: "block", reason: action.previewPlainText };
  }
  if (action.kind === "fallback_active_model") {
    return contextOutput(dialect, action.systemInstruction || "");
  }
  return {};
}
