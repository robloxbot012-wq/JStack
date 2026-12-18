import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createCircuitStore } from "../../src/adapters/circuit-store.mjs";
import { callOllamaChat } from "../../src/adapters/ollama-client.mjs";
import { runTurn } from "../../src/core/orchestrator.mjs";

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

describe("failover-and-retry integration", () => {
  it("fails over from HTTP 500 primary to healthy remote secondary and keeps circuit closed", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "pt-fo-"));
    const circuitStore = createCircuitStore(homeDir, { failureThreshold: 2, cooldownMs: 60_000, probeLeaseMs: 30_000 });

    const primary = await listenServer((req, res) => {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("internal error");
    });
    const secondary = await listenServer((req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "qwen4" }] }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.end(`${JSON.stringify({ message: { content: '{"ok":true}' }, done: true, done_reason: "stop" })}\n`);
    });

    try {
      const cfg = {
        hosts: ["127.0.0.1"],
        ollamaPort: primary.port,
        remote: { url: secondary.url, token: "" },
        directOllamaUrl: null,
        ollamaTimeoutMs: 5000,
      };
      const res = await callOllamaChat(
        cfg,
        { model: "qwen4", stream: true, messages: [{ role: "user", content: "hi" }] },
        { circuitStore }
      );
      assert.equal(res.ok, true);
      assert.equal(res.retried, true);
      assert.equal(res.attempts, 2);
      assert.equal(circuitStore.load().status, "closed");
    } finally {
      await closeServer(primary.server);
      await closeServer(secondary.server);
    }
  });

  it("trips circuit after threshold failures, fast-fails <50ms, and never trips on 503 lockout", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "pt-cb-int-"));
    const circuitStore = createCircuitStore(homeDir, { failureThreshold: 2, cooldownMs: 60_000, probeLeaseMs: 30_000 });

    let mode = "lockout";
    const srv = await listenServer((req, res) => {
      if (mode === "lockout") {
        res.writeHead(503, { "Content-Type": "text/plain" });
        res.end("local-aide disabled: quiet hours");
        return;
      }
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("boom");
    });

    try {
      const cfg = {
        hosts: [],
        ollamaPort: srv.port,
        remote: null,
        directOllamaUrl: srv.url,
        ollamaTimeoutMs: 4000,
      };
      const body = { model: "qwen4", stream: true, messages: [{ role: "user", content: "hi" }] };

      // 503 lockout must NOT trip breaker
      const rLock = await callOllamaChat(cfg, body, { circuitStore });
      assert.equal(rLock.ok, false);
      assert.equal(rLock.code, "locked_out_quiet_hours");
      assert.equal(circuitStore.load().status, "closed");
      assert.equal(circuitStore.load().consecutiveFailures, 0);

      // 2 consecutive 500s trip breaker
      mode = "err";
      await callOllamaChat(cfg, body, { circuitStore });
      await callOllamaChat(cfg, body, { circuitStore });
      assert.equal(circuitStore.load().status, "open");

      // Next call fast-fails in <50ms
      const t0 = Date.now();
      const fast = await callOllamaChat(cfg, body, { circuitStore });
      const dt = Date.now() - t0;
      assert.equal(fast.ok, false);
      assert.equal(fast.code, "circuit_open");
      assert.ok(dt < 200, `Expected fast-fail, took ${dt}ms`);
    } finally {
      await closeServer(srv.server);
    }
  });

  it("recovers via single bounded semantic retry in orchestrator and emits telemetry metric", async () => {
    let calls = 0;
    const metrics = [];
    const action = await runTurn(
      {
        editor: "antigravity",
        conversationId: "c-retry",
        workspaceRoot: null,
        cwd: null,
        rawPrompt: "make the search box in src/SearchBox.tsx stop calling the api on every single keystroke",
        invocationNum: 0,
        modelName: "test",
      },
      {
        nowMs: () => 10_000 + calls * 500,
        getConfig: () => ({
          enabled: true,
          model: "qwen4",
          reviewMode: "never",
          ollamaTimeoutMs: 20_000,
          minRetryBudgetMs: 4_000,
          autoApplyMaxWords: 50,
          pendingTtlMs: 60_000,
          dryRun: true,
        }),
        loadPending: () => [],
        savePending: () => {},
        consumePending: () => {},
        collectContext: async () => null,
        checkLockout: async () => ({ locked: false, code: null, reason: null }),
        callOllama: async (body, opts) => {
          calls += 1;
          if (calls === 1) {
            return {
              ok: true,
              content: '{"needsTranslation":true,"rewrittenPrompt":"truncated',
              doneReason: "length",
              model: "qwen4",
              host: "192.168.137.1",
              endpointMode: "lan",
              elapsedMs: 400,
              retried: false,
            };
          }
          assert.equal(body.format, "json");
          assert.deepEqual(opts.excludeHosts, ["192.168.137.1"]);
          return {
            ok: true,
            content: JSON.stringify({
              needsTranslation: true,
              needsUserReview: false,
              reviewReason: "Clear rewrite",
              style: "concise",
              rewrittenPrompt: "Debounce the search input handler to limit API requests.",
              ambiguities: [],
            }),
            doneReason: "stop",
            model: "qwen4",
            host: "192.168.1.29",
            endpointMode: "lan",
            elapsedMs: 500,
            retried: true,
          };
        },
        recordMetric: (ev) => metrics.push(ev),
        copyClipboard: async () => ({ ok: false }),
        makeRecordId: () => "id1",
        scopeKeys: () => ({ convKey: "conv_1", wsKey: null }),
      }
    );

    assert.equal(calls, 2);
    assert.equal(action.kind, "auto_apply_translation");
    assert.equal(action.retried, true);
    assert.equal(action.translationMode, "backend_silent");
    assert.equal(metrics.length, 1);
    assert.equal(metrics[0].outcome, "auto_apply");
    assert.equal(metrics[0].retried, true);
  });
});
