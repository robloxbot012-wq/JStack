import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { getCircuitStatePath } from "../../src/adapters/circuit-store.mjs";
import { loadEvalFixtures, runEvalSuite } from "../../src/adapters/eval-runner.mjs";

function listenServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: addr.port, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe("eval-runner integration", () => {
  it("runs dry-run eval suite across all 18 curated fixtures and writes JSON + Markdown reports", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "pt-eval-dry-"));
    const fixtures = loadEvalFixtures();
    assert.equal(fixtures.length, 18);

    const res = await runEvalSuite({
      config: { model: "qwen4-35b-a3b:iq4xs", ollamaTimeoutMs: 10_000, autoApplyMaxWords: 50 },
      dryRun: true,
      outDir,
    });

    assert.equal(res.summary.runMode, "dry_run");
    assert.equal(res.summary.fixtureCount, 18);
    assert.equal(res.summary.deterministicPassRate, 100);
    assert.equal(res.summary.passThroughCount, 3);
    assert.equal(res.summary.evaluatedPairs, 15);
    assert.equal(res.summary.winRate, 100);
    assert.equal(existsSync(res.jsonPath), true);
    assert.equal(existsSync(res.mdPath), true);
  });

  it("runs end-to-end against mocked Ollama HTTP server without touching live circuit-breaker.json", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "pt-eval-http-"));
    let reqCount = 0;

    const srv = await listenServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        reqCount += 1;
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        const parsed = JSON.parse(body);
        const sys = parsed.messages?.[0]?.content || "";
        let content;
        if (sys.includes("backend prompt translation layer")) {
          content = JSON.stringify({
            needsTranslation: true,
            needsUserReview: false,
            reviewReason: "Clear rewrite",
            style: "concise",
            rewrittenPrompt: "Reduce overfitting in train.py using weight decay and validation early stopping.",
            ambiguities: [],
          });
        } else if (sys.includes("impartial code-engineering evaluator")) {
          const isSecond = reqCount % 2 === 1;
          content = JSON.stringify({
            winner: isSecond ? "A" : "B",
            scores: isSecond ? { A: 5, B: 3 } : { A: 3, B: 5 },
            reason: "Translated plan is more specific.",
          });
        } else {
          content = "- Update train.py with regularization and validation monitoring.";
        }
        res.end(`${JSON.stringify({ message: { content }, done: true, done_reason: "stop" })}\n`);
      });
    });

    try {
      const res = await runEvalSuite({
        config: {
          homeDir,
          model: "qwen4-35b-a3b:iq4xs",
          hosts: [],
          ollamaPort: srv.port,
          directOllamaUrl: srv.url,
          remote: null,
          ollamaTimeoutMs: 10_000,
          autoApplyMaxWords: 50,
        },
        limit: 1,
        category: "informal_shorthand",
      });

      assert.equal(res.summary.runMode, "live");
      assert.equal(res.summary.fixtureCount, 1);
      assert.equal(res.summary.translatedWins, 1);
      assert.equal(res.summary.deterministicPassRate, 100);
      assert.equal(existsSync(getCircuitStatePath(homeDir)), false);
    } finally {
      await closeServer(srv.server);
    }
  });
});
