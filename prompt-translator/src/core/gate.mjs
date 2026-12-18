import { matchPendingApproval, normalizeExact } from "./similarity.mjs";
import { CONTEXT_INJECTING_EDITORS, sha256Tag } from "./types.mjs";

/**
 * Evaluate the deterministic 6-tier priority gating state machine.
 * Pending-approval and fallback anti-loop checks run strictly before word-count
 * thresholds so >15-word approved prompts never re-trigger translation.
 *
 * @param {import("./types.mjs").HookRequest} request
 * @param {import("./types.mjs").ParsedPrompt} parsed
 * @param {import("./types.mjs").PendingRecord[]} pendingCandidates Ordered: conv_ first, then newest ws_
 * @param {{ enabled: boolean }} config
 * @returns {import("./types.mjs").GateDecision}
 */
export function evaluateGate(request, parsed, pendingCandidates, config) {
  if (request.editor === "antigravity" && request.invocationNum !== 0) {
    return {
      action: "pass_through",
      reason: "non_zero_invocation",
      matchedRecord: null,
      matchMode: null,
    };
  }

  if (config?.enabled === false) {
    return {
      action: "pass_through",
      reason: "disabled",
      matchedRecord: null,
      matchMode: null,
    };
  }

  if (!parsed.trimmed) {
    return {
      action: "pass_through",
      reason: "empty_prompt",
      matchedRecord: null,
      matchMode: null,
    };
  }

  // Priority 1: Manual /raw bypass.
  if (parsed.hasRawPrefix) {
    return {
      action: "pass_through",
      reason: "manual_raw_bypass",
      matchedRecord: null,
      matchMode: null,
    };
  }

  // Priority 2: Pending approval & fallback anti-loop (evaluated BEFORE word counts).
  if (request.editor === "cursor") {
    if (parsed.cursorFallbackWrapper.markerId) {
      const markerMatch = pendingCandidates.find(
        (rec) =>
          rec.kind === "cursor_fallback_wrapper" &&
          rec.fallbackMarkerId === parsed.cursorFallbackWrapper.markerId
      );
      if (markerMatch) {
        return {
          action: "pass_through",
          reason: "cursor_fallback_wrapper_approved",
          matchedRecord: markerMatch,
          matchMode: "fallback_marker",
        };
      }
    }

    if (parsed.cursorFallbackWrapper.detected) {
      const anyWrapper = pendingCandidates.find(
        (rec) => rec.kind === "cursor_fallback_wrapper"
      );
      return {
        action: "pass_through",
        reason: "cursor_fallback_wrapper_sentinel",
        matchedRecord: anyWrapper || null,
        matchMode: "fallback_sentinel",
      };
    }
  }

  if (CONTEXT_INJECTING_EDITORS.has(request.editor)) {
    const turn2Record = pendingCandidates.find(
      (rec) => rec.kind === "antigravity_fallback_awaiting_approval"
    );
    if (turn2Record) {
      const incomingHash = sha256Tag(normalizeExact(request.rawPrompt));
      if (incomingHash !== turn2Record.rawPromptHash) {
        return {
          action: "pass_through",
          reason: "antigravity_fallback_approval_turn",
          matchedRecord: turn2Record,
          matchMode: "antigravity_turn2_fallback",
        };
      }
    }
  }

  for (const record of pendingCandidates) {
    if (record.kind !== "translation") continue;
    const match = matchPendingApproval(request.rawPrompt, record);
    if (match.matched) {
      return {
        action: "pass_through",
        reason: "pending_approval_matched",
        matchedRecord: record,
        matchMode: match.mode,
      };
    }
  }

  if (request.forceTranslate) {
    return {
      action: "translate",
      reason: "forced_cli",
    };
  }

  // Priority 3: Pure slash-command-only turn.
  if (parsed.isPureSlashCommandOnly) {
    return {
      action: "pass_through",
      reason: "pure_slash_command",
      matchedRecord: null,
      matchMode: null,
    };
  }

  // Priority 4: Over 15 natural-language words ALWAYS translate.
  if (parsed.naturalWordCount > 15) {
    return {
      action: "translate",
      reason: "over_15_words",
    };
  }

  // Priority 5: Short confirmations / replies (<= 15 words).
  if (parsed.naturalWordCount < 4 || parsed.isShortConfirmation) {
    return {
      action: "pass_through",
      reason: "short_or_confirmation",
      matchedRecord: null,
      matchMode: null,
    };
  }

  // Priority 6: Remaining 4 to 15 word prompts translate.
  return {
    action: "translate",
    reason: "normal_4_to_15_words",
  };
}
