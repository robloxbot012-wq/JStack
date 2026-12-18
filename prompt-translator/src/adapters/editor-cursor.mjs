import { formatAutoAppliedInstruction } from "../core/prompt-contract.mjs";

/**
 * Format compact auto-applied handoff text for Cursor MCP retrieval:
 * 1-line [Clarified Prompt] header, <= 120 words, no ambiguity filler.
 * @param {string | import("../core/types.mjs").HookAction} actionOrText
 * @param {{ maxWords?: number }} [opts]
 * @returns {string}
 */
export function formatCursorAutoHandoff(actionOrText, opts = {}) {
  const raw =
    typeof actionOrText === "string"
      ? actionOrText
      : actionOrText?.systemInstruction || actionOrText?.translation?.rewrittenPrompt || "";
  return formatAutoAppliedInstruction(raw, opts);
}

/**
 * Parse Cursor beforeSubmitPrompt stdin JSON into normalized HookRequest.
 * @param {string} rawStdin
 * @returns {import("../core/types.mjs").HookRequest}
 */
export function parseCursorInput(rawStdin) {
  let payload = {};
  try {
    const parsed = JSON.parse(String(rawStdin || "{}"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      payload = parsed;
    }
  } catch {
    payload = {};
  }

  const workspaceRoots = Array.isArray(payload.workspace_roots) ? payload.workspace_roots : [];
  const cwd = typeof payload.cwd === "string" && payload.cwd.trim() ? payload.cwd.trim() : null;
  const firstWs =
    typeof workspaceRoots[0] === "string" && workspaceRoots[0].trim()
      ? workspaceRoots[0].trim()
      : null;

  const convRaw = payload.conversation_id || payload.session_id || payload.conversationId;
  const conversationId =
    typeof convRaw === "string" && convRaw.trim() ? convRaw.trim() : null;

  return {
    editor: "cursor",
    conversationId,
    workspaceRoot: firstWs || cwd,
    cwd: cwd || firstWs,
    rawPrompt: typeof payload.prompt === "string" ? payload.prompt : "",
    invocationNum: 0,
    modelName:
      typeof payload.model === "string" && payload.model.trim()
        ? payload.model.trim()
        : null,
  };
}

/**
 * Encode HookAction into strict Cursor beforeSubmitPrompt stdout JSON.
 * Only "continue" and "user_message" are supported.
 * @param {import("../core/types.mjs").HookAction} action
 * @returns {{ continue: boolean, user_message?: string }}
 */
export function encodeCursorOutput(action) {
  if (!action || action.kind === "pass_through" || action.kind === "auto_apply_translation") {
    return { continue: true };
  }

  if (action.kind === "pause_with_preview") {
    return {
      continue: false,
      user_message: action.previewMarkdown,
    };
  }

  if (action.kind === "fallback_active_model") {
    return {
      continue: false,
      user_message: action.userMarkdown,
    };
  }

  return { continue: true };
}
