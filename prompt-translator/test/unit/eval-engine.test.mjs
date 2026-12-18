import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  aggregateEvalResults,
  buildDownstreamTaskRequest,
  buildJudgeRequest,
  checkDeterministicInvariants,
  formatEvalReportMarkdown,
  parseJudgeOutput,
  reconcilePairedJudgment,
} from "../../src/core/eval-engine.mjs";

describe("eval-engine", () => {
  it("builds think=false temperature=0 downstream and judge requests", () => {
    const down = buildDownstreamTaskRequest({ prompt: "fix bug", model: "qwen4" });
    assert.equal(down.think, false);
    assert.equal(down.options.temperature, 0);

    const judge = buildJudgeRequest({
      rawPrompt: "fix bug",
      outputA: "plan A",
      outputB: "plan B",
      model: "qwen4",
    });
    assert.equal(judge.think, false);
    assert.equal(judge.options.temperature, 0);
    assert.equal(judge.format.additionalProperties, false);
  });

  it("reconciles swapped paired judgments and detects position bias honestly", () => {
    const pWin1 = parseJudgeOutput(JSON.stringify({ winner: "B", scores: { A: 3, B: 5 }, reason: "B is clearer" }));
    const pWin2 = parseJudgeOutput(JSON.stringify({ winner: "A", scores: { A: 5, B: 3 }, reason: "A is clearer" }));
    assert.deepEqual(reconcilePairedJudgment(pWin1, pWin2), {
      verdict: "translated_win",
      avgRawScore: 3,
      avgTranslatedScore: 5,
    });

    const pBias1 = parseJudgeOutput(JSON.stringify({ winner: "A", scores: { A: 4, B: 3 }, reason: "First" }));
    const pBias2 = parseJudgeOutput(JSON.stringify({ winner: "A", scores: { A: 4, B: 3 }, reason: "First again" }));
    assert.equal(reconcilePairedJudgment(pBias1, pBias2).verdict, "tie_position_bias");

    assert.equal(reconcilePairedJudgment({ ok: false }, pWin2).verdict, "judge_error");
  });

  it("enforces deterministic invariants and aggregates report without inflating pass-throughs", () => {
    const fixture = {
      id: "f1",
      category: "verbatim_artifacts",
      rawPrompt: "/plan fix @train.py",
      expectTranslation: true,
      requiredVerbatim: ["/plan", "@train.py"],
      forbiddenSubstrings: ["(prevent"],
    };

    const bad = checkDeterministicInvariants(fixture, {
      kind: "auto_apply_translation",
      latencyMs: 500,
      translation: {
        rewrittenPrompt: "Fix train.py (prevent overfitting).",
        ambiguities: ['[Check] Verify path "ghost.py" exists'],
      },
    });
    assert.equal(bad.ok, false);
    assert.ok(bad.failures.some((f) => f.includes("missing_verbatim:/plan")));
    assert.ok(bad.failures.some((f) => f.includes("forbidden_substring:(prevent")));
    assert.ok(bad.failures.some((f) => f.includes("hallucinated_path")));

    const report = aggregateEvalResults(
      [
        {
          id: "c1",
          category: "informal_shorthand",
          verdict: "translated_win",
          translationLatencyMs: 1200,
          deterministic: { ok: true, failures: [] },
        },
        {
          id: "c2",
          category: "already_clear",
          verdict: "skipped_no_change",
          translationLatencyMs: 800,
          deterministic: { ok: true, failures: [] },
        },
      ],
      { model: "qwen4", dryRun: true }
    );

    assert.equal(report.runMode, "dry_run");
    assert.equal(report.evaluatedPairs, 1);
    assert.equal(report.passThroughCount, 1);
    assert.equal(report.winRate, 100);
    const md = formatEvalReportMarkdown(report);
    assert.ok(md.includes("Prompt Translator Offline A/B Eval Report (dry_run)"));
  });
});
