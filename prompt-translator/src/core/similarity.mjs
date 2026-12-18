import { sha256Hex } from "./types.mjs";

const WORD_SEGMENTER = new Intl.Segmenter("und", { granularity: "word" });

/**
 * Exact canonicalization preserving meaning while normalizing line endings and spacing.
 * @param {string} text
 * @returns {string}
 */
export function normalizeExact(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Lowercased canonical form for similarity comparisons.
 * @param {string} text
 * @returns {string}
 */
export function normalizeLower(text) {
  return normalizeExact(text).toLowerCase();
}

/**
 * Tokenize normalized text into word-like tokens.
 * @param {string} normalizedLower
 * @returns {string[]}
 */
function tokenizeWords(normalizedLower) {
  const out = [];
  for (const seg of WORD_SEGMENTER.segment(normalizedLower)) {
    if (seg.isWordLike) out.push(seg.segment);
  }
  return out;
}

/**
 * Build multiset frequency map for items.
 * @param {string[]} items
 * @returns {Map<string, number>}
 */
function toFreqMap(items) {
  const map = new Map();
  for (const item of items) {
    map.set(item, (map.get(item) || 0) + 1);
  }
  return map;
}

/**
 * Compute multiset intersection count between two frequency maps.
 * @param {Map<string, number>} a
 * @param {Map<string, number>} b
 * @returns {number}
 */
function multisetOverlap(a, b) {
  let overlap = 0;
  for (const [key, countA] of a.entries()) {
    const countB = b.get(key);
    if (countB) overlap += countA < countB ? countA : countB;
  }
  return overlap;
}

/**
 * Build character trigram multiset strings.
 * @param {string} normalizedLower
 * @returns {string[]}
 */
function buildTrigrams(normalizedLower) {
  const collapsed = normalizedLower.replace(/\s+/g, " ").trim();
  if (!collapsed) return [];
  const padded = `  ${collapsed}  `;
  const trigrams = [];
  for (let i = 0; i <= padded.length - 3; i += 1) {
    trigrams.push(padded.slice(i, i + 3));
  }
  return trigrams;
}

/**
 * Compute token and trigram similarity metrics between two strings.
 * @param {string} incomingText
 * @param {string} targetText
 */
export function computeSimilarityMetrics(incomingText, targetText) {
  const aLower = normalizeLower(incomingText);
  const bLower = normalizeLower(targetText);
  const tokensA = tokenizeWords(aLower);
  const tokensB = tokenizeWords(bLower);

  const mapA = toFreqMap(tokensA);
  const mapB = toFreqMap(tokensB);
  const overlap = multisetOverlap(mapA, mapB);

  const tokenDice =
    tokensA.length + tokensB.length === 0
      ? 0
      : (2 * overlap) / (tokensA.length + tokensB.length);
  const containmentIn = tokensA.length === 0 ? 0 : overlap / tokensA.length;

  const triA = buildTrigrams(aLower);
  const triB = buildTrigrams(bLower);
  const triOverlap = multisetOverlap(toFreqMap(triA), toFreqMap(triB));
  const trigramDice =
    triA.length + triB.length === 0
      ? 0
      : (2 * triOverlap) / (triA.length + triB.length);

  const combined = 0.55 * tokenDice + 0.45 * trigramDice;
  const maxLen = Math.max(aLower.length, bLower.length);
  const lenRatio = maxLen === 0 ? 0 : Math.min(aLower.length, bLower.length) / maxLen;

  return {
    combined,
    tokenDice,
    trigramDice,
    containmentIn,
    overlap,
    maxLen,
    lenRatio,
  };
}

/**
 * Evaluate whether an incoming prompt is a pasted or lightly edited approval
 * of a pending record without falsely matching edits to the original raw prompt.
 * @param {string} incomingRaw
 * @param {import("./types.mjs").PendingRecord} record
 * @returns {{ matched: boolean, mode: string | null, reason: string, score: number }}
 */
export function matchPendingApproval(incomingRaw, record) {
  const incomingNorm = normalizeExact(incomingRaw);
  const incomingLower = incomingNorm.toLowerCase();
  const incomingHash = `sha256:${sha256Hex(incomingNorm)}`;

  // Stage 0: hard exclusion against the original raw prompt.
  if (
    incomingHash === record.rawPromptHash ||
    (record.rawPrompt && incomingLower === normalizeLower(record.rawPrompt))
  ) {
    return { matched: false, mode: null, reason: "identical_to_raw_prompt", score: 0 };
  }

  // Stage 1: exact hash match on rewrittenPrompt (or Cursor fallback wrapper).
  if (incomingHash === record.rewrittenPromptHash) {
    return { matched: true, mode: "exact_hash", reason: "exact_hash", score: 1.0 };
  }

  // Stage 2: exact match after stripping inline parenthetical explanations.
  if (
    record.rewrittenWithoutExplanations &&
    incomingNorm === normalizeExact(record.rewrittenWithoutExplanations)
  ) {
    return {
      matched: true,
      mode: "explanations_stripped_exact",
      reason: "explanations_stripped_exact",
      score: 1.0,
    };
  }

  // Stage 3: pasted rewrite containing extra user addendum (<= 2.5x length).
  const candidateTargets = [record.rewrittenPrompt, record.rewrittenWithoutExplanations]
    .filter((t) => typeof t === "string" && t.trim().length > 0);

  for (const target of candidateTargets) {
    const targetLower = normalizeLower(target);
    if (
      targetLower.length >= 20 &&
      incomingLower.includes(targetLower) &&
      incomingLower.length <= targetLower.length * 2.5
    ) {
      return {
        matched: true,
        mode: "contained_with_addendum",
        reason: "contained_with_addendum",
        score: 0.95,
      };
    }
  }

  // Stage 4: multi-signal edited similarity against both full and explanation-stripped targets.
  let best = null;
  for (const target of candidateTargets) {
    const metrics = computeSimilarityMetrics(incomingRaw, target);
    if (!best || metrics.combined > best.combined) {
      best = metrics;
    }
  }
  if (!best) {
    return { matched: false, mode: null, reason: "no_target", score: 0 };
  }

  const rawMetrics = record.rawPrompt
    ? computeSimilarityMetrics(incomingRaw, record.rawPrompt)
    : { combined: 0 };

  // Unconditional anti-raw-edit guard: reject if incoming is closer to rawPrompt than rewrite.
  if (record.rawPrompt && rawMetrics.combined > best.combined - 0.05) {
    return {
      matched: false,
      mode: null,
      reason: "closer_to_raw_prompt",
      score: best.combined,
    };
  }

  const minCombined = best.maxLen < 30 ? 0.72 : 0.62;
  const standardEditMatch = best.combined >= minCombined && best.lenRatio >= 0.45;
  const trimmedBulletsMatch =
    best.containmentIn >= 0.75 && best.overlap >= 4 && best.lenRatio >= 0.25;

  if (standardEditMatch || trimmedBulletsMatch) {
    return {
      matched: true,
      mode: "fuzzy_edited",
      reason: standardEditMatch ? "fuzzy_edited" : "trimmed_core_match",
      score: best.combined,
    };
  }

  return {
    matched: false,
    mode: null,
    reason: "below_threshold",
    score: best.combined,
  };
}
