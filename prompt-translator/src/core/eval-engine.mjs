import { computePercentile } from "./telemetry.mjs";

export const JUDGE_RESPONSE_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["winner", "scores", "reason"],
  properties: {
    winner: { type: "string", enum: ["A", "B", "tie"] },
    scores: {
      type: "object",
      additionalProperties: false,
      required: ["A", "B"],
      properties: {
        A: { type: "integer", minimum: 1, maximum: 5 },
        B: { type: "integer", minimum: 1, maximum: 5 },
      },
    },
    reason: { type: "string" },
  },
});

const DOWNSTREAM_SYSTEM_PROMPT = `You are a senior software engineer. Produce a crisp, actionable technical implementation plan or fix (3 to 8 concise bullet points) for the developer's request, grounded strictly in the provided workspace context. Never invent file paths that are not mentioned.`;

const JUDGE_SYSTEM_PROMPT = `You are an impartial code-engineering evaluator comparing two assistant responses (Response A and Response B) to the same developer intent.
Score both on: (1) technical accuracy, (2) scope discipline (no invented files or unrequested bloat), (3) clarity and actionability.
Return ONLY valid JSON matching the schema: {"winner":"A"|"B"|"tie","scores":{"A":1..5,"B":1..5},"reason":"brief 1-sentence reason"}.
Be strict: choose "tie" when both responses are roughly equal in quality.`;

export function buildDownstreamTaskRequest({ prompt, taskContext = "", model, numPredict = 512 }) {
  const userContent = taskContext
    ? `<workspace_context>\n${taskContext}\n</workspace_context>\n\n<developer_request>\n${prompt}\n</developer_request>`
    : prompt;
  return {
    model,
    stream: true,
    think: false,
    keep_alive: "15m",
    options: {
      temperature: 0,
      num_ctx: 4096,
      num_predict: numPredict,
    },
    messages: [
      { role: "system", content: DOWNSTREAM_SYSTEM_PROMPT },
      { role: "user", content: userContent },
    ],
  };
}

export function buildJudgeRequest({ rawPrompt, taskContext = "", outputA, outputB, model }) {
  const userContent = [
    taskContext ? `<workspace_context>\n${taskContext}\n</workspace_context>` : null,
    `<original_developer_intent>\n${rawPrompt}\n</original_developer_intent>`,
    `<response_A>\n${outputA}\n</response_A>`,
    `<response_B>\n${outputB}\n</response_B>`,
  ]
    .filter(Boolean)
    .join("\n\n");

  return {
    model,
    stream: true,
    think: false,
    keep_alive: "15m",
    format: JUDGE_RESPONSE_SCHEMA,
    options: {
      temperature: 0,
      num_ctx: 6144,
      num_predict: 256,
    },
    messages: [
      { role: "system", content: JUDGE_SYSTEM_PROMPT },
      { role: "user", content: userContent },
    ],
  };
}

export function parseJudgeOutput(rawContent) {
  let text = String(rawContent ?? "").trim();
  text = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const fence = text.match(/```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i);
  if (fence) text = fence[1].trim();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    const first = text.indexOf("{");
    const last = text.lastIndexOf("}");
    if (first >= 0 && last > first) {
      try {
        parsed = JSON.parse(text.slice(first, last + 1));
      } catch {
        parsed = null;
      }
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "Judge returned invalid JSON" };
  }
  const winner = parsed.winner;
  if (winner !== "A" && winner !== "B" && winner !== "tie") {
    return { ok: false, reason: `Invalid judge winner: ${String(winner)}` };
  }
  const scoreA = Number(parsed.scores?.A);
  const scoreB = Number(parsed.scores?.B);
  if (!Number.isFinite(scoreA) || !Number.isFinite(scoreB)) {
    return { ok: false, reason: "Judge missing numeric scores" };
  }
  return {
    ok: true,
    winner,
    scores: { A: scoreA, B: scoreB },
    reason: typeof parsed.reason === "string" ? parsed.reason.trim().slice(0, 240) : "",
  };
}

/**
 * Reconcile swapped paired judgments:
 * - passRawFirst: A = rawOutput, B = translatedOutput
 * - passTranslatedFirst: A = translatedOutput, B = rawOutput
 */
export function reconcilePairedJudgment(passRawFirst, passTranslatedFirst) {
  if (!passRawFirst?.ok || !passTranslatedFirst?.ok) {
    return {
      verdict: "judge_error",
      avgRawScore: null,
      avgTranslatedScore: null,
    };
  }
  const avgRawScore = Number(((passRawFirst.scores.A + passTranslatedFirst.scores.B) / 2).toFixed(2));
  const avgTranslatedScore = Number(
    ((passRawFirst.scores.B + passTranslatedFirst.scores.A) / 2).toFixed(2)
  );

  const w1 = passRawFirst.winner; // B means translated won
  const w2 = passTranslatedFirst.winner; // A means translated won

  if (w1 === "B" && w2 === "A") {
    return { verdict: "translated_win", avgRawScore, avgTranslatedScore };
  }
  if (w1 === "A" && w2 === "B") {
    return { verdict: "raw_win", avgRawScore, avgTranslatedScore };
  }
  if (w1 === "tie" && w2 === "tie") {
    return { verdict: "tie", avgRawScore, avgTranslatedScore };
  }
  return { verdict: "tie_position_bias", avgRawScore, avgTranslatedScore };
}

/**
 * Run deterministic invariant checks against a fixture and its runTurn action.
 */
export function checkDeterministicInvariants(fixture, action, opts = {}) {
  const failures = [];
  const maxLatencyMs = Number(opts.maxLatencyMs) > 0 ? Number(opts.maxLatencyMs) : 28_000;

  if (!action || action.kind === "fallback_active_model") {
    failures.push(`translation_failed:${action?.unavailableCode || "unknown"}`);
    return { ok: false, failures };
  }

  const isPassThrough = action.kind === "pass_through";
  const rewritten = isPassThrough
    ? fixture.rawPrompt
    : String(action.translation?.rewrittenPrompt || "");

  if (fixture.expectTranslation === false) {
    // Already-clear prompt: should either pass through or stay unchanged without bloating.
    if (!isPassThrough && !action.translation?.unchanged) {
      const ratio = rewritten.length / Math.max(1, fixture.rawPrompt.length);
      if (ratio > 1.8) {
        failures.push(`over_rewrote_clear_prompt (ratio=${ratio.toFixed(2)})`);
      }
    }
  } else if (!isPassThrough) {
    if (!rewritten.trim()) {
      failures.push("empty_rewritten_prompt");
    }
  }

  for (const token of fixture.requiredVerbatim || []) {
    if (!rewritten.includes(token)) {
      failures.push(`missing_verbatim:${token}`);
    }
  }

  for (const forbidden of fixture.forbiddenSubstrings || []) {
    if (rewritten.toLowerCase().includes(String(forbidden).toLowerCase())) {
      failures.push(`forbidden_substring:${forbidden}`);
    }
  }

  const ambiguities = action.translation?.ambiguities || [];
  for (const note of ambiguities) {
    if (/^\[Check\] Verify path/i.test(String(note))) {
      failures.push(`hallucinated_path:${note}`);
    }
  }

  if (typeof action.latencyMs === "number" && action.latencyMs > maxLatencyMs) {
    failures.push(`latency_exceeded:${action.latencyMs}ms>${maxLatencyMs}ms`);
  }

  return { ok: failures.length === 0, failures };
}

export function aggregateEvalResults(results, meta = {}) {
  const list = Array.isArray(results) ? results : [];
  const byCategory = {};
  const latencies = [];
  const regressions = [];

  let deterministicPassCount = 0;
  let evaluatedPairs = 0;
  let passThroughCount = 0;
  let translatedWins = 0;
  let rawWins = 0;
  let ties = 0;
  let positionBiasTies = 0;
  let judgeErrors = 0;

  for (const item of list) {
    const cat = item.category || "uncategorized";
    if (!byCategory[cat]) {
      byCategory[cat] = {
        total: 0,
        evaluatedPairs: 0,
        passThrough: 0,
        translatedWins: 0,
        rawWins: 0,
        ties: 0,
        positionBiasTies: 0,
        deterministicPasses: 0,
      };
    }
    const bucket = byCategory[cat];
    bucket.total += 1;

    if (item.deterministic?.ok) {
      deterministicPassCount += 1;
      bucket.deterministicPasses += 1;
    } else {
      regressions.push({
        id: item.id,
        category: cat,
        type: "deterministic_failure",
        details: item.deterministic?.failures || [],
      });
    }

    if (typeof item.translationLatencyMs === "number" && item.translationLatencyMs > 0) {
      latencies.push(item.translationLatencyMs);
    }

    if (item.verdict === "skipped_no_change") {
      passThroughCount += 1;
      bucket.passThrough += 1;
    } else if (item.verdict === "translated_win") {
      evaluatedPairs += 1;
      translatedWins += 1;
      bucket.evaluatedPairs += 1;
      bucket.translatedWins += 1;
    } else if (item.verdict === "raw_win") {
      evaluatedPairs += 1;
      rawWins += 1;
      bucket.evaluatedPairs += 1;
      bucket.rawWins += 1;
      regressions.push({
        id: item.id,
        category: cat,
        type: "raw_win",
        details: [
          `avgRaw=${item.avgRawScore} vs avgTranslated=${item.avgTranslatedScore}`,
        ],
      });
    } else if (item.verdict === "tie") {
      evaluatedPairs += 1;
      ties += 1;
      bucket.evaluatedPairs += 1;
      bucket.ties += 1;
    } else if (item.verdict === "tie_position_bias") {
      evaluatedPairs += 1;
      positionBiasTies += 1;
      bucket.evaluatedPairs += 1;
      bucket.positionBiasTies += 1;
    } else if (item.verdict === "judge_error") {
      evaluatedPairs += 1;
      judgeErrors += 1;
      bucket.evaluatedPairs += 1;
    }
  }

  latencies.sort((a, b) => a - b);
  const pct = (num, den) => (den > 0 ? Number(((num / den) * 100).toFixed(1)) : null);

  return {
    runMode: meta.dryRun ? "dry_run" : "live",
    model: meta.model || null,
    startedAt: meta.startedAt || null,
    finishedAt: meta.finishedAt || null,
    fixtureCount: list.length,
    evaluatedPairs,
    passThroughCount,
    translatedWins,
    rawWins,
    ties,
    positionBiasTies,
    judgeErrors,
    winRate: pct(translatedWins, evaluatedPairs),
    tieRate: pct(ties + positionBiasTies, evaluatedPairs),
    lossRate: pct(rawWins, evaluatedPairs),
    positionBiasRate: pct(positionBiasTies, evaluatedPairs),
    deterministicPassRate: pct(deterministicPassCount, list.length),
    latencyMs: {
      p50: computePercentile(latencies, 50),
      p95: computePercentile(latencies, 95),
    },
    byCategory,
    regressions,
    cases: list,
  };
}

export function formatEvalReportMarkdown(summary) {
  const fmtPct = (v) => (v === null || v === undefined ? "n/a" : `${v}%`);
  const lines = [
    `# Prompt Translator Offline A/B Eval Report (${summary.runMode})`,
    "",
    `- Model: \`${summary.model || "n/a"}\``,
    `- Fixtures: ${summary.fixtureCount} (${summary.evaluatedPairs} A/B pairs, ${summary.passThroughCount} pass-throughs)`,
    `- Deterministic invariants: ${fmtPct(summary.deterministicPassRate)}`,
    `- A/B Win / Tie / Loss: ${fmtPct(summary.winRate)} / ${fmtPct(summary.tieRate)} / ${fmtPct(summary.lossRate)}`,
    `- Judge position-bias rate: ${fmtPct(summary.positionBiasRate)} (${summary.positionBiasTies} conflicted pairs)`,
    `- Translation latency p50 / p95: ${summary.latencyMs.p50 ?? "n/a"}ms / ${summary.latencyMs.p95 ?? "n/a"}ms`,
    "",
    "## Category Breakdown",
    "",
    "| Category | Total | Pairs | Wins | Ties | Bias Ties | Losses | Det. Pass |",
    "|---|---:|---:|---:|---:|---:|---:|---:|",
  ];

  for (const [cat, b] of Object.entries(summary.byCategory || {})) {
    lines.push(
      `| ${cat} | ${b.total} | ${b.evaluatedPairs} | ${b.translatedWins} | ${b.ties} | ${b.positionBiasTies} | ${b.rawWins} | ${b.deterministicPasses}/${b.total} |`
    );
  }

  if (summary.regressions.length > 0) {
    lines.push("", "## Regressions", "");
    for (const r of summary.regressions) {
      lines.push(`- \`${r.id}\` (${r.category}) [${r.type}]: ${r.details.join("; ")}`);
    }
  } else {
    lines.push("", "## Regressions", "", "None.");
  }

  return `${lines.join("\n")}\n`;
}
