import { CURSOR_FALLBACK_SENTINEL } from "./types.mjs";

const WORD_SEGMENTER = new Intl.Segmenter("und", { granularity: "word" });

const KNOWN_EXTENSIONS = new Set([
  "mjs", "cjs", "js", "ts", "tsx", "jsx", "py", "json", "jsonc", "md",
  "yml", "yaml", "toml", "ps1", "cmd", "sh", "sql", "css", "scss", "html",
  "rs", "go", "java", "cs", "cpp", "c", "h", "txt", "log", "env", "lock",
  "xml", "ini", "cfg", "conf"
]);

const EXACT_CONFIRMATIONS = new Set([
  "yes", "y", "yeah", "yep", "yup", "sure", "ok", "okay", "k", "kk",
  "go", "go ahead", "proceed", "continue", "keep going", "carry on",
  "looks good", "looks great", "looks good to me", "lgtm", "sounds good",
  "approve", "approved", "confirm", "confirmed", "accept", "accepted",
  "done", "skip", "cancel", "abort", "stop", "no", "n", "nope",
  "never mind", "nevermind", "thanks", "thank you", "thx", "ty",
  "got it", "understood", "all good", "ship it", "do it", "run it",
  "apply it", "make it so", "next", "same", "agreed", "correct",
  "right", "exactly", "perfect", "great", "awesome", "retry", "try again",
  "好的", "好", "行", "可以", "继续", "确认", "通过", "跳过", "取消"
]);

const CONFIRMATION_VOCAB = new Set([
  "yes", "y", "yeah", "yep", "yup", "sure", "ok", "okay", "k", "kk",
  "alright", "fine", "good", "great", "perfect", "awesome", "correct",
  "right", "exactly", "go", "ahead", "proceed", "continue", "keep", "going",
  "carry", "on", "looks", "sounds", "to", "me", "lgtm", "approve", "approved",
  "confirm", "confirmed", "accept", "accepted", "done", "skip", "cancel",
  "abort", "stop", "no", "nope", "n", "thanks", "thank", "you", "thx", "ty",
  "got", "it", "understood", "ship", "do", "run", "apply", "make", "so",
  "next", "same", "agreed", "please", "pls", "now", "for", "with", "that",
  "this", "the", "one", "and", "then", "just", "all", "i", "let", "lets",
  "use", "pick", "choose", "select", "prefer", "want", "is", "works",
  "option", "choice", "candidate", "plan", "variant", "approach", "step",
  "item", "number", "retry", "try", "again",
  "好的", "好", "行", "可以", "继续", "确认", "通过", "跳过", "取消"
]);

const OPTION_SELECTION_RE = /^(?:(?:yes|yeah|yep|ok|okay|sure|go|proceed|approved?|go with|lets go with|let s go with|use|pick|choose|select|do)\s+)?(?:option|choice|candidate|plan|variant|approach|step|item|number)?\s*(?:[a-d]\d?|\d{1,2}[a-z]?)$/i;

function pushUnique(list, value) {
  if (value && !list.includes(value)) list.push(value);
}

/**
 * Strip trailing sentence punctuation from unquoted URLs, paths, or mentions.
 * @param {string} token
 * @returns {{ clean: string, trailing: string }}
 */
function trimTrailingPunctuation(token) {
  let clean = token;
  let trailing = "";
  while (clean.length > 0 && /[.,;:!?`)\]]/.test(clean[clean.length - 1])) {
    const ch = clean[clean.length - 1];
    if (ch === ")" && /\([^)]*\)/.test(clean)) break;
    if (ch === "]" && /\[[^\]]*\]/.test(clean)) break;
    trailing = ch + trailing;
    clean = clean.slice(0, -1);
  }
  return { clean, trailing };
}

/**
 * Check whether a relative slash-separated token is a genuine filesystem path
 * rather than prose pairs like yes/no, UI/UX, or version pairs like v1/v2.0.
 * @param {string} candidate
 * @returns {boolean}
 */
function isPlausibleRelativePath(candidate) {
  const withoutLine = candidate.replace(/:\d+(?:-\d+)?$/, "");
  if (withoutLine.includes("\\")) return true;
  const parts = withoutLine.split("/").filter(Boolean);
  if (parts.length < 2) return false;
  if (parts.every((seg) => /^v?\d+(?:\.\d+)*$/i.test(seg))) return false;
  if (parts.length >= 3) return true;
  const last = parts[parts.length - 1];
  const extMatch = last.match(/\.([A-Za-z][A-Za-z0-9]{0,7})$/);
  if (extMatch) return true;
  const commonDirs = new Set([
    "src", "test", "tests", "lib", "app", "apps", "bin", "scripts", "docs",
    "config", "configs", "state", "packages", "pkg", "cmd", "internal", "api"
  ]);
  return commonDirs.has(parts[0].toLowerCase());
}

/**
 * Detect whether naturalText is a short closed-vocabulary confirmation.
 * @param {string} naturalText
 * @param {number} naturalWordCount
 * @param {boolean} hasStructuredArtifacts
 * @returns {boolean}
 */
function detectShortConfirmation(naturalText, naturalWordCount, hasStructuredArtifacts) {
  if (naturalWordCount === 0 || naturalWordCount > 15 || hasStructuredArtifacts) {
    return false;
  }
  const normalized = naturalText
    .toLowerCase()
    .replace(/['’]/g, " ")
    .replace(/[.,!?;:"()\[\]{}。！？，、]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!normalized) return false;
  if (EXACT_CONFIRMATIONS.has(normalized)) return true;
  if (OPTION_SELECTION_RE.test(normalized)) return true;

  const words = [...WORD_SEGMENTER.segment(normalized)]
    .filter((seg) => seg.isWordLike)
    .map((seg) => seg.segment);

  if (words.length === 0 || words.length > 8) return false;
  let hasCore = false;
  for (const word of words) {
    if (/^(?:[a-d]\d|\d{1,2})$/.test(word)) {
      hasCore = true;
      continue;
    }
    if (!CONFIRMATION_VOCAB.has(word)) {
      return false;
    }
    if (EXACT_CONFIRMATIONS.has(word)) {
      hasCore = true;
    }
  }
  return hasCore;
}

/**
 * Parse and mask structured prompt artifacts in one deterministic sequence.
 * @param {string} rawInput
 * @returns {import("./types.mjs").ParsedPrompt}
 */
export function parsePrompt(rawInput) {
  const raw = String(rawInput ?? "");
  const trimmed = raw.trim();

  const sentinelDetected =
    raw.includes(CURSOR_FALLBACK_SENTINEL) ||
    /^\s*\[Prompt Translator Fallback\b/i.test(raw);
  const markerMatch = raw.match(/\[pt-fb:([a-f0-9]{8})\]/i);
  const cursorFallbackWrapper = {
    detected: sentinelDetected,
    markerId: markerMatch ? markerMatch[1].toLowerCase() : null,
  };

  const hasRawPrefix = /^\s*\/raw(?=$|[\s,:;!?])/i.test(raw);

  const fencedCodeBlocks = [];
  const inlineCodeSpans = [];
  const urls = [];
  const atFileMentions = [];
  const filePaths = [];
  const leadingSlashCommands = [];
  const inlineSlashCommands = [];

  // 1. Extract fenced code blocks (preserving exact raw slices and creating placeholders).
  const fenceRegex = /(^|\r?\n)([ \t]*)(`{3,}|~{3,})[^\r\n]*(?:\r?\n[\s\S]*?(?:\r?\n\2\3[ \t]*(?=\r?\n|$)|$)|$)/g;
  let placeholderCursor = 0;
  let promptWithCodePlaceholders = "";
  let workAfterFences = "";
  let fenceMatch;
  while ((fenceMatch = fenceRegex.exec(raw)) !== null) {
    const leadingNewline = fenceMatch[1];
    const blockStart = fenceMatch.index + leadingNewline.length;
    const blockRaw = raw.slice(blockStart, fenceMatch.index + fenceMatch[0].length);
    const index = fencedCodeBlocks.length + 1;
    fencedCodeBlocks.push({ index, raw: blockRaw });

    promptWithCodePlaceholders += raw.slice(placeholderCursor, blockStart) + `[[CODE_BLOCK_${index}]]`;
    workAfterFences += raw.slice(placeholderCursor, blockStart) + " ";
    placeholderCursor = blockStart + blockRaw.length;
  }
  promptWithCodePlaceholders += raw.slice(placeholderCursor);
  workAfterFences += raw.slice(placeholderCursor);

  let work = workAfterFences;

  // 2. Mask inline backtick code spans (masking path-like or >3-token spans, keeping short identifiers countable).
  work = work.replace(/`+([^`\r\n]+)`+/g, (full, inner) => {
    const idx = inlineCodeSpans.length + 1;
    inlineCodeSpans.push({ index: idx, raw: full });
    const innerTrimmed = inner.trim();
    const tokenCount = innerTrimmed ? innerTrimmed.split(/\s+/).length : 0;
    const looksPathLike = /[\\/:]/.test(innerTrimmed);
    if (looksPathLike && !/:\/\//.test(innerTrimmed) && !/^\/[a-z][a-z0-9_-]*$/i.test(innerTrimmed)) {
      if (
        /^[A-Za-z]:[\\/]/.test(innerTrimmed) ||
        /^\\\\/.test(innerTrimmed) ||
        /^\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+/.test(innerTrimmed) ||
        isPlausibleRelativePath(innerTrimmed) ||
        /\.[A-Za-z0-9]{1,8}$/.test(innerTrimmed)
      ) {
        pushUnique(filePaths, innerTrimmed);
      }
      return " ";
    }
    if (looksPathLike || tokenCount > 3) {
      return " ";
    }
    return ` ${innerTrimmed} `;
  });

  // 3. Mask URLs.
  work = work.replace(/\b(?:https?|wss?|file):\/\/[^\s<>"'`)\]]+/gi, (match) => {
    const { clean, trailing } = trimTrailingPunctuation(match);
    pushUnique(urls, clean);
    return ` ${trailing}`;
  });

  // 4. Mask @file and @symbol mentions (never emails).
  work = work.replace(/(?:^|(?<=[\s(\["']))@(?:(?:"[^"\r\n]+")|(?:'[^'\r\n]+')|(?:[A-Za-z0-9_.\-\\/:~#]+))/g, (match) => {
    if (/^@["']/.test(match)) {
      pushUnique(atFileMentions, match);
      return " ";
    }
    const { clean, trailing } = trimTrailingPunctuation(match);
    if (clean.length > 1) {
      pushUnique(atFileMentions, clean);
      return ` ${trailing}`;
    }
    return match;
  });

  // 5a. Mask Windows drive paths and UNC paths.
  work = work.replace(/(?:"[A-Za-z]:[\\/][^"\r\n]+"|[A-Za-z]:[\\/][^\s"'`<>|*?]+|\\\\[^\s\\/:*?"<>|]+\\[^\s"'`<>|*?]+)/g, (match) => {
    if (match.startsWith('"') && match.endsWith('"')) {
      pushUnique(filePaths, match);
      return " ";
    }
    const { clean, trailing } = trimTrailingPunctuation(match);
    pushUnique(filePaths, clean);
    return ` ${trailing}`;
  });

  // 5b. Mask dot-relative, home-relative, and rooted multi-segment POSIX paths (/etc/hosts, /api/chat).
  work = work.replace(/(?:^|(?<=[\s(\["']))(?:(?:\.\.?|~)[\\/][^\s"'`<>|*?]+|\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+(?::\d+(?:-\d+)?)?)/g, (match) => {
    const { clean, trailing } = trimTrailingPunctuation(match);
    pushUnique(filePaths, clean);
    return ` ${trailing}`;
  });

  // 5c. Mask unambiguous relative multi-segment paths (sparing yes/no, UI/UX, v1/v2.0).
  work = work.replace(/(?:^|(?<=[\s(\["']))[A-Za-z0-9_.-]+(?:[\\/][A-Za-z0-9_.-]+)+(?::\d+(?:-\d+)?)?(?=$|[\s,.;:!?)\]`"'])/g, (match) => {
    const { clean, trailing } = trimTrailingPunctuation(match);
    if (!isPlausibleRelativePath(clean)) return match;
    pushUnique(filePaths, clean);
    return ` ${trailing}`;
  });

  // 5d. Mask bare code/config filenames with known extensions.
  work = work.replace(/(?:^|(?<=[\s(\["']))[A-Za-z0-9_.-]+\.(?:[A-Za-z0-9]{1,6})(?::\d+(?:-\d+)?)?(?=$|[\s,.;:!?)\]`"'])/g, (match) => {
    const { clean, trailing } = trimTrailingPunctuation(match);
    const base = clean.replace(/:\d+(?:-\d+)?$/, "");
    const extMatch = base.match(/\.([A-Za-z0-9]{1,6})$/);
    if (!extMatch || !KNOWN_EXTENSIONS.has(extMatch[1].toLowerCase())) {
      return match;
    }
    if (/^\d+\.\d+$/.test(base)) return match;
    pushUnique(filePaths, clean);
    return ` ${trailing}`;
  });

  // 6. Mask slash commands.
  work = work.replace(/(?:^|(?<=\s))(\/[A-Za-z][A-Za-z0-9_-]*)(?=$|[\s,.;:!?)\]])/g, (full, cmd) => {
    pushUnique(inlineSlashCommands, cmd);
    return " ";
  });

  // Identify leading chained slash commands from trimmed raw text in exact order.
  let cursor = trimmed;
  while (true) {
    const m = cursor.match(/^(\/[A-Za-z][A-Za-z0-9_-]*)(?=$|[\s,.;:!?)\]])/);
    if (!m) break;
    pushUnique(leadingSlashCommands, m[1]);
    cursor = cursor.slice(m[1].length).replace(/^\s+/, "");
  }
  for (let i = inlineSlashCommands.length - 1; i >= 0; i -= 1) {
    if (leadingSlashCommands.includes(inlineSlashCommands[i])) {
      const escaped = inlineSlashCommands[i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (!new RegExp(`(?:^|\\s)${escaped}(?=$|[\\s,.;:!?\\)\\]])`).test(cursor)) {
        inlineSlashCommands.splice(i, 1);
      }
    }
  }

  // 7. Count natural-language words with Intl.Segmenter.
  const naturalText = work.replace(/\s+/g, " ").trim();
  let naturalWordCount = 0;
  if (naturalText.length > 0) {
    for (const seg of WORD_SEGMENTER.segment(naturalText)) {
      if (seg.isWordLike) naturalWordCount += 1;
    }
  }

  const hasStructuredArtifacts =
    fencedCodeBlocks.length > 0 ||
    urls.length > 0 ||
    atFileMentions.length > 0 ||
    filePaths.length > 0;

  const isPureSlashCommandOnly =
    leadingSlashCommands.length + inlineSlashCommands.length > 0 &&
    naturalWordCount === 0 &&
    !hasStructuredArtifacts &&
    inlineCodeSpans.length === 0;

  const isShortConfirmation = detectShortConfirmation(
    naturalText,
    naturalWordCount,
    hasStructuredArtifacts
  );

  return {
    raw,
    trimmed,
    hasRawPrefix,
    leadingSlashCommands,
    inlineSlashCommands,
    atFileMentions,
    filePaths,
    urls,
    fencedCodeBlocks,
    inlineCodeSpans,
    promptWithCodePlaceholders,
    naturalText,
    naturalWordCount,
    isPureSlashCommandOnly,
    isShortConfirmation,
    cursorFallbackWrapper,
  };
}
