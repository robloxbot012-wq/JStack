#!/usr/bin/env node
// Term-canonicalization eval: runs each fixture through the real translator path
// (runTurn + callOllamaChat, backend_silent mode like the live hooks) and checks that a
// canonical domain term appears in rewrittenPrompt. Never fabricates a score: if no
// engine endpoint is reachable it prints "SKIPPED: engine offline" and exits 2.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadRuntimeConfig } from "../../src/adapters/config.mjs";
import { callOllamaChat, resolveOllamaEndpoints } from "../../src/adapters/ollama-client.mjs";
import { runTurn } from "../../src/core/orchestrator.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturesPath = resolve(__dirname, "../fixtures/term-canonicalization.json");
const jsonOut = process.argv.includes("--json");

export function matchTerms(rewrittenPrompt, expectAny) {
  const text = String(rewrittenPrompt || "").toLowerCase();
  return expectAny.find((term) => text.includes(term.toLowerCase())) || null;
}

async function main() {
  const fixtures = JSON.parse(readFileSync(fixturesPath, "utf8"));
  const cfg = loadRuntimeConfig();
  const evalConfig = {
    ...cfg,
    enabled: true,
    reviewMode: "never",
    dryRun: true,
    telemetryEnabled: false,
    circuitBreakerEnabled: false,
  };

  const endpoints = await resolveOllamaEndpoints(evalConfig);
  if (endpoints.length === 0) {
    console.log("SKIPPED: engine offline (no reachable endpoint)");
    process.exitCode = 2;
    return;
  }

  const cases = [];
  for (const fixture of fixtures) {
    const t0 = Date.now();
    const action = await runTurn(
      {
        editor: "cli",
        conversationId: `termeval_${fixture.id}`,
        workspaceRoot: null,
        cwd: null,
        rawPrompt: fixture.rawPrompt,
        invocationNum: 0,
        modelName: evalConfig.model,
        forceTranslate: true,
        previewExplanations: false,
      },
      {
        nowMs: () => Date.now(),
        getConfig: () => evalConfig,
        loadPending: () => [],
        savePending: () => {},
        consumePending: () => {},
        collectContext: async () => null,
        checkLockout: async () => ({ locked: false, code: null, reason: null }),
        callOllama: (body, callOpts) => callOllamaChat(evalConfig, body, { ...callOpts, circuitStore: null }),
        copyClipboard: async () => ({ ok: false, method: "eval", error: "disabled" }),
        makeRecordId: (ms) => `termeval_${ms}`,
        scopeKeys: () => ({ convKey: null, wsKey: null }),
      }
    );
    const rewrittenPrompt = action.translation?.rewrittenPrompt ?? null;
    const engineError = action.kind === "fallback_active_model";
    const matched = engineError ? null : matchTerms(rewrittenPrompt, fixture.expectAny);
    cases.push({
      id: fixture.id,
      domain: fixture.domain,
      kind: action.kind,
      engineError,
      pass: Boolean(matched),
      matched,
      ms: Date.now() - t0,
      rewrittenPrompt,
    });
    if (!jsonOut) {
      console.log(`${matched ? "PASS" : engineError ? "ERR " : "FAIL"}  ${fixture.id}  (${Date.now() - t0}ms)  ${rewrittenPrompt ?? action.kind}`);
    }
  }

  const errors = cases.filter((c) => c.engineError).length;
  const passed = cases.filter((c) => c.pass).length;
  const summary = {
    model: evalConfig.model,
    endpoint: endpoints[0].baseUrl,
    total: cases.length,
    passed,
    engineErrors: errors,
    passRate: `${passed}/${cases.length}`,
    at: new Date().toISOString(),
  };
  if (jsonOut) {
    console.log(JSON.stringify({ summary, cases }, null, 2));
  } else {
    console.log(`\nterm-canonicalization: ${passed}/${cases.length} passed, ${errors} engine errors, model=${summary.model}, endpoint=${summary.endpoint}`);
  }
  if (errors === cases.length) process.exitCode = 2;
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exitCode = 1;
});
