import { formatAutoAppliedInstruction } from "../core/prompt-contract.mjs";
import { normalizeInvocationNum } from "../core/types.mjs";

/**
 * Parse Antigravity PreInvocation stdin JSON into normalized HookRequest.
 * Normalizes omitted or null invocationNum to 0 per protojson default rules.
 * @param {string} rawStdin
 * @returns {import("../core/types.mjs").HookRequest}
 */
export function parseAntigravityInput(rawStdin) {
  let payload = {};
  try {
    const parsed = JSON.parse(String(rawStdin || "{}"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      payload = parsed;
    }
  } catch {
    payload = {};
  }

  const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
  const cwd = typeof payload.cwd === "string" && payload.cwd.trim() ? payload.cwd.trim() : null;
  const firstWs =
    typeof workspacePaths[0] === "string" && workspacePaths[0].trim()
      ? workspacePaths[0].trim()
      : null;

  return {
    editor: "antigravity",
    conversationId:
      typeof payload.conversationId === "string" && payload.conversationId.trim()
        ? payload.conversationId.trim()
        : null,
    workspaceRoot: firstWs || cwd,
    cwd: cwd || firstWs,
    rawPrompt: typeof payload.lastUserInput === "string" ? payload.lastUserInput : "",
    invocationNum: normalizeInvocationNum(payload.invocationNum),
    modelName:
      typeof payload.modelName === "string" && payload.modelName.trim()
        ? payload.modelName.trim()
        : null,
  };
}

/**
 * Encode HookAction into strict PreInvocationHookResult protojson.
 * Unrecognized top-level keys cause Antigravity deserialization to fail open.
 * @param {import("../core/types.mjs").HookAction} action
 * @param {{ pauseStepType?: "systemMessage" | "errorMessage" }} [opts]
 * @returns {object}
 */
export function encodeAntigravityOutput(action, opts = {}) {
  if (!action || action.kind === "pass_through") {
    return {};
  }

  if (action.kind === "auto_apply_translation") {
    const compactInstruction = formatAutoAppliedInstruction(
      action.systemInstruction || action.translation?.rewrittenPrompt || ""
    );
    if (!compactInstruction) {
      return {};
    }
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: compactInstruction,
          },
        },
      ],
    };
  }

  if (action.kind === "pause_with_preview") {
    if (opts.pauseStepType === "errorMessage") {
      return {
        injectSteps: [
          {
            errorMessage: {
              userMessage: action.previewPlainText,
            },
          },
        ],
        terminationBehavior: "terminate",
      };
    }

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: "",
            metadata: {
              user_markdown: action.previewMarkdown,
            },
          },
        },
      ],
      terminationBehavior: "terminate",
    };
  }

  if (action.kind === "fallback_active_model") {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: action.systemInstruction || "",
            metadata: {
              user_markdown: action.userMarkdown,
            },
          },
        },
      ],
    };
  }

  return {};
}
