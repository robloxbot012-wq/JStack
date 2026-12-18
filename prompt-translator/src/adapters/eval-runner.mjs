import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  aggregateEvalResults,
  buildDownstreamTaskRequest,
  buildJudgeRequest,
  checkDeterministicInvariants,
  formatEvalReportMarkdown,
  parseJudgeOutput,
  reconcilePairedJudgment,
} from "../core/eval-engine.mjs";
import { runTurn } from "../core/orchestrator.mjs";
import { atomicWriteFileSync } from "./config.mjs";
import { callOllamaChat } from "./ollama-client.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_FIXTURES_PATH = resolve(__dirname, "../../eval/fixtures.json");

export function loadEvalFixtures(fixturesPath = DEFAULT_FIXTURES_PATH, opts = {}) {
  const raw = JSON.parse(readFileSync(fixturesPath, "utf8"));
  if (!Array.isArray(raw)) {
    throw new Error(`Eval fixtures must be a JSON array: ${fixturesPath}`);
  }
  let list = raw;
  if (opts.category) {
    list = list.filter((f) => f.category === opts.category);
  }
  if (Number.isFinite(opts.limit) && opts.limit > 0) {
    list = list.slice(0, opts.limit);
  }
  return list;
}

function createDryRunTransport(fixture) {
  let callIdx = 0;
  return async (body) => {
    callIdx += 1;
    if (callIdx === 1) {
      // Translator call
      if (fixture.expectTranslation === false) {
        return {
          ok: true,
          content: JSON.stringify({
            needsTranslation: false,
            needsUserReview: false,
            reviewReason: "Already clear request",
            style: "concise",
            rewrittenPrompt: fixture.rawPrompt,
            ambiguities: [],
          }),
          doneReason: "stop",
          model: body.model,
          endpointMode: "local",
          host: "dry-run",
          elapsedMs: 12,
        };
      }
      const verbatimSuffix =
        fixture.requiredVerbatim && fixture.requiredVerbatim.length > 0
          ? ` ${fixture.requiredVerbatim.join(" ")}`
          : "";
      return {
        ok: true,
        content: JSON.stringify({
          needsTranslation: true,
          needsUserReview: false,
          reviewReason: "Dry-run clear technical rewrite",
          style: "concise",
          rewrittenPrompt: `Clarified technical instruction for: ${fixture.id}.${verbatimSuffix}`.trim(),
          ambiguities: [],
        }),
        doneReason: "stop",
        model: body.model,
        endpointMode: "local",
        host: "dry-run",
        elapsedMs: 15,
      };
    }
    if (callIdx === 2 || callIdx === 3) {
      return {
        ok: true,
        content: `- Step 1: Implement change for ${fixture.id} (arm ${callIdx - 1}).`,
        doneReason: "stop",
        model: body.model,
        endpointMode: "local",
        host: "dry-run",
        elapsedMs: 10,
      };
    }
    // Judge calls (pass 1: A=raw, B=translated -> pick B; pass 2: A=translated, B=raw -> pick A)
    const winner = callIdx === 4 ? "B" : "A";
    const scores = callIdx === 4 ? { A: 3, B: 4 } : { A: 4, B: 3 };
    return {
      ok: true,
      content: JSON.stringify({ winner, scores, reason: "Dry-run deterministic verdict" }),
      doneReason: "stop",
      model: body.model,
      endpointMode: "local",
      host: "dry-run",
      elapsedMs: 8,
    };
  };
}

/**
 * Run offline A/B eval benchmark.
 * Isolates circuitStore: null and disables telemetry so offline eval never contaminates live state.
 */
export async function runEvalSuite({
  config,
  fixturesPath = DEFAULT_FIXTURES_PATH,
  fixtures,
  dryRun = false,
  limit,
  category,
  outDir,
  transport,
  nowMs = () => Date.now(),
}) {
  const startedAt = new Date(nowMs()).toISOString();
  const list = Array.isArray(fixtures)
    ? fixtures
        .filter((f) => (!category ? true : f.category === category))
        .slice(0, Number.isFinite(limit) && limit > 0 ? limit : undefined)
    : loadEvalFixtures(fixturesPath, { category, limit });

  const evalConfig = {
    ...config,
    enabled: true,
    reviewMode: "never",
    dryRun: true,
    telemetryEnabled: false,
    circuitBreakerEnabled: false,
  };

  const cases = [];

  for (const fixture of list) {
    const activeTransport = dryRun
      ? createDryRunTransport(fixture)
      : transport ||
        ((body, callOpts) =>
          callOllamaChat(evalConfig, body, { ...callOpts, circuitStore: null }));

    const t0 = nowMs();
    const action = await runTurn(
      {
        editor: "cli",
        conversationId: `eval_${fixture.id}`,
        workspaceRoot: fixture.workspaceContext?.workspaceRoot || null,
        cwd: fixture.workspaceContext?.workspaceRoot || null,
        rawPrompt: fixture.rawPrompt,
        invocationNum: 0,
        modelName: evalConfig.model,
        forceTranslate: true,
        previewExplanations: false,
      },
      {
        nowMs,
        getConfig: () => evalConfig,
        loadPending: () => [],
        savePending: () => {},
        consumePending: () => {},
        collectContext: async () => fixture.workspaceContext || null,
        checkLockout: async () => ({ locked: false, code: null, reason: null }),
        callOllama: (body, callOpts) => activeTransport(body, callOpts),
        copyClipboard: async () => ({ ok: false, method: "eval", error: "disabled" }),
        makeRecordId: (ms) => `eval_${ms}`,
        scopeKeys: () => ({ convKey: null, wsKey: null }),
      }
    );
    const translationLatencyMs =
      typeof action.latencyMs === "number" ? action.latencyMs : Math.max(1, nowMs() - t0);

    const deterministic = checkDeterministicInvariants(fixture, action, {
      maxLatencyMs: evalConfig.ollamaTimeoutMs,
    });

    if (action.kind === "fallback_active_model") {
      cases.push({
        id: fixture.id,
        category: fixture.category,
        verdict: "translation_failed",
        translationLatencyMs,
        deterministic,
        avgRawScore: null,
        avgTranslatedScore: null,
      });
      continue;
    }

    const isPassThrough =
      action.kind === "pass_through" ||
      !action.translation?.rewrittenPrompt ||
      action.translation.rewrittenPrompt.trim() === fixture.rawPrompt.trim();

    if (isPassThrough) {
      cases.push({
        id: fixture.id,
        category: fixture.category,
        verdict: "skipped_no_change",
        translationLatencyMs,
        deterministic,
        avgRawScore: null,
        avgTranslatedScore: null,
      });
      continue;
    }

    const rewrittenPrompt = action.translation.rewrittenPrompt;
    const rawResp = await activeTransport(
      buildDownstreamTaskRequest({
        prompt: fixture.rawPrompt,
        taskContext: fixture.taskContext || "",
        model: evalConfig.model,
      })
    );
    const transResp = await activeTransport(
      buildDownstreamTaskRequest({
        prompt: rewrittenPrompt,
        taskContext: fixture.taskContext || "",
        model: evalConfig.model,
      })
    );

    if (!rawResp.ok || !transResp.ok) {
      cases.push({
        id: fixture.id,
        category: fixture.category,
        verdict: "judge_error",
        translationLatencyMs,
        deterministic,
        avgRawScore: null,
        avgTranslatedScore: null,
      });
      continue;
    }

    const judge1Raw = await activeTransport(
      buildJudgeRequest({
        rawPrompt: fixture.rawPrompt,
        taskContext: fixture.taskContext || "",
        outputA: rawResp.content,
        outputB: transResp.content,
        model: evalConfig.model,
      })
    );
    const judge2Raw = await activeTransport(
      buildJudgeRequest({
        rawPrompt: fixture.rawPrompt,
        taskContext: fixture.taskContext || "",
        outputA: transResp.content,
        outputB: rawResp.content,
        model: evalConfig.model,
      })
    );

    const pass1 = judge1Raw.ok ? parseJudgeOutput(judge1Raw.content) : { ok: false, reason: judge1Raw.reason };
    const pass2 = judge2Raw.ok ? parseJudgeOutput(judge2Raw.content) : { ok: false, reason: judge2Raw.reason };
    const reconciled = reconcilePairedJudgment(pass1, pass2);

    cases.push({
      id: fixture.id,
      category: fixture.category,
      verdict: reconciled.verdict,
      translationLatencyMs,
      deterministic,
      avgRawScore: reconciled.avgRawScore,
      avgTranslatedScore: reconciled.avgTranslatedScore,
    });
  }

  const finishedAt = new Date(nowMs()).toISOString();
  const summary = aggregateEvalResults(cases, {
    model: evalConfig.model,
    startedAt,
    finishedAt,
    dryRun,
  });
  const markdown = formatEvalReportMarkdown(summary);

  let jsonPath = null;
  let mdPath = null;
  if (outDir) {
    jsonPath = join(outDir, "eval-report.json");
    mdPath = join(outDir, "eval-report.md");
    atomicWriteFileSync(jsonPath, `${JSON.stringify(summary, null, 2)}\n`);
    atomicWriteFileSync(mdPath, markdown);
  }

  return { summary, markdown, jsonPath, mdPath };
}
