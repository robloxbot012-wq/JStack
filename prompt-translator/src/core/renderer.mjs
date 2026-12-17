/**
 * Pure presentation helpers for chat previews, adaptive Markdown fences, and alerts.
 */

/**
 * Compute a safe outer Markdown backtick fence longer than any backtick run in text.
 * @param {string} text
 * @returns {string}
 */
export function computeAdaptiveFence(text) {
  let maxRun = 2;
  const matches = String(text ?? "").match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxRun) maxRun = m.length;
    }
  }
  return "`".repeat(Math.max(4, maxRun + 1));
}

/**
 * Render pause preview for normal local qwen4 translation.
 * Ambiguity notes appear ONLY below the copyable prompt block, never inside clipboard text.
 * @param {{
 *   translation: import("./types.mjs").TranslationResult,
 *   clipboard: import("./types.mjs").ClipboardResult,
 *   model: string,
 *   latencyMs: number
 * }} params
 * @returns {{ markdown: string, plainText: string }}
 */
export function renderPausePreview({ translation, clipboard, model, latencyMs }) {
  const secs = (latencyMs / 1000).toFixed(1);
  const fence = computeAdaptiveFence(translation.rewrittenPrompt);

  const mdLines = [`**[Prompt Translator · ${model} · ${secs}s]**`];
  if (clipboard.ok) {
    mdLines.push(
      "Copied the rewritten prompt to your clipboard. Press `Ctrl+V`, edit anything if needed, and press `Enter` to run (or prefix `/raw` to bypass)."
    );
  } else if (clipboard.method === "dry_run") {
    mdLines.push("Preview only (pass `--copy` to copy to clipboard).");
  } else {
    mdLines.push(
      `Auto-copy to clipboard failed (${clipboard.error || "unavailable"}). Copy the prompt below manually, edit if needed, and press \`Enter\` (or prefix \`/raw\` to bypass).`
    );
  }
  mdLines.push("", `${fence}text`, translation.rewrittenPrompt, fence);

  if (translation.ambiguities.length > 0) {
    mdLines.push("", "**Ambiguity / Check before submitting (not copied to clipboard):**");
    for (const note of translation.ambiguities) {
      mdLines.push(`- ${note}`);
    }
  }

  const plainLines = [`Prompt Translator (${model}, ${secs}s)`];
  if (clipboard.ok) {
    plainLines.push("Copied to clipboard. Press Ctrl+V, edit if needed, and press Enter (or prefix /raw to bypass).");
  } else if (clipboard.method === "dry_run") {
    plainLines.push("Preview only (pass --copy to copy to clipboard).");
  } else {
    plainLines.push(`Auto-copy failed (${clipboard.error || "unavailable"}). Copy the prompt below manually:`);
  }
  plainLines.push("", translation.rewrittenPrompt);
  if (translation.ambiguities.length > 0) {
    plainLines.push("", "Check before submitting (not copied to clipboard):");
    for (const note of translation.ambiguities) {
      plainLines.push(`- ${note}`);
    }
  }

  return {
    markdown: mdLines.join("\n"),
    plainText: plainLines.join("\n"),
  };
}

/**
 * Render Cursor user_message when local qwen4 is unavailable and active-model fallback runs.
 * @param {{
 *   unavailableReason: string,
 *   wrapperText: string,
 *   clipboard: import("./types.mjs").ClipboardResult
 * }} params
 * @returns {string}
 */
export function renderCursorFallbackMessage({ unavailableReason, wrapperText, clipboard }) {
  const fence = computeAdaptiveFence(wrapperText);
  const lines = [
    `**[Prompt Translator Fallback]** Local \`qwen4\` unavailable (${unavailableReason}).`,
  ];
  if (clipboard.ok) {
    lines.push(
      "Copied a translate-then-approve prompt wrapper to your clipboard. Press `Ctrl+V` then `Enter` so your active Cursor model rewrites it and waits for your approval (or prefix `/raw` to run your original prompt directly)."
    );
  } else {
    lines.push(
      `Auto-copy to clipboard failed (${clipboard.error || "unavailable"}). Copy the wrapper below and paste it to let your active Cursor model rewrite and wait for approval (or prefix \`/raw\` to bypass):`,
      "",
      `${fence}text`,
      wrapperText,
      fence
    );
  }
  return lines.join("\n");
}

/**
 * Render non-blocking auto-applied translation for short, unambiguous rewrites.
 * @param {{
 *   translation: import("./types.mjs").TranslationResult,
 *   model: string,
 *   latencyMs: number
 * }} params
 * @returns {{ systemInstruction: string, markdown: string, plainText: string }}
 */
export function renderAutoApplyPreview({ translation, model, latencyMs }) {
  const secs = (latencyMs / 1000).toFixed(1);
  const sysLines = [
    "[Prompt Translator | Auto-Applied Single-Turn Clarification]",
    "Treat this clarified technical interpretation as the authoritative meaning of the user's immediately preceding message and execute directly without pausing to ask for prompt approval:",
    "",
    translation.rewrittenPrompt,
  ];
  if (translation.ambiguities.length > 0) {
    sysLines.push("", "Possible ambiguities noted by local translator (handle sensibly or ask only if truly blocking):");
    for (const note of translation.ambiguities) {
      sysLines.push(`- ${note}`);
    }
  }
  const systemInstruction = sysLines.join("\n");

  const mdLines = [
    `> **[Prompt Translator · ${model} · ${secs}s · Auto-sent to AI]**`,
    `> ${translation.rewrittenPrompt.replace(/\r?\n/g, "\n> ")}`,
  ];
  if (translation.ambiguities.length > 0) {
    mdLines.push(">", "> _Notes:_");
    for (const note of translation.ambiguities) {
      mdLines.push(`> - ${note}`);
    }
  }
  const markdown = mdLines.join("\n");

  const plainLines = [`Prompt Translator (${model}, ${secs}s, auto-sent to AI)`, "", translation.rewrittenPrompt];
  if (translation.ambiguities.length > 0) {
    plainLines.push("", "Notes:");
    for (const note of translation.ambiguities) {
      plainLines.push(`- ${note}`);
    }
  }
  const plainText = plainLines.join("\n");

  return { systemInstruction, markdown, plainText };
}
