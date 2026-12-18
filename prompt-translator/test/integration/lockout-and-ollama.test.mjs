import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { loadRuntimeConfig } from "../../src/adapters/config.mjs";
import { checkLockout, inQuietHours } from "../../src/adapters/lockout.mjs";
import { callOllamaChat } from "../../src/adapters/ollama-client.mjs";
import { buildOllamaChatRequest } from "../../src/core/prompt-contract.mjs";
import { parsePrompt } from "../../src/core/prompt-parser.mjs";

const cleanups = [];
afterEach(async () => {
  delete process.env.LOCAL_AIDE_FORCE_QUIET;
  delete process.env.LOCAL_AIDE_IGNORE_QUIET;
  delete process.env.LOCAL_AIDE_FORCE_TRAINING;
  delete process.env.LOCAL_AIDE_IGNORE_TRAINING;
  delete process.env.PROMPT_TRANSLATOR_LORA_STATE_DIR;
  delete process.env.PROMPT_TRANSLATOR_OLLAMA_URL;
  delete process.env.PROMPT_TRANSLATOR_HOME;
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try { await fn(); } catch {}
  }
});

function startMockServer(handler) {
  return new Promise((resolvePromise) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      cleanups.push(() => new Promise((r) => server.close(() => r())));
      resolvePromise({ server, port: addr.port, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe("lockout and ollama-client", () => {
  it("enforces Asia/Shanghai 00:30-06:00 quiet hours boundaries accurately", () => {
    delete process.env.LOCAL_AIDE_IGNORE_QUIET;
    delete process.env.LOCAL_AIDE_FORCE_QUIET;
    // 00:29 UTC+8 == 16:29 UTC previous day
    const t0029 = Date.UTC(2026, 5, 1, 16, 29, 0);
    const t0030 = Date.UTC(2026, 5, 1, 16, 30, 0);
    const t0559 = Date.UTC(2026, 5, 1, 21, 59, 0);
    const t0600 = Date.UTC(2026, 5, 1, 22, 0, 0);
    assert.equal(inQuietHours(t0029), false);
    assert.equal(inQuietHours(t0030), true);
    assert.equal(inQuietHours(t0559), true);
    assert.equal(inQuietHours(t0600), false);
  });

  it("short-circuits unlocked when local training-status.json reports idle or dead PID, and locks on live PID", async () => {
    const home = mkdtempSync(join(os.tmpdir(), "pt-cfg-"));
    const loraDir = mkdtempSync(join(os.tmpdir(), "pt-lora-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    cleanups.push(() => rmSync(loraDir, { recursive: true, force: true }));

    let monitorHits = 0;
    const mon = await startMockServer((req, res) => {
      monitorHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ trainingStatus: { state: "running", stage: "train" } }));
    });

    process.env.PROMPT_TRANSLATOR_HOME = home;
    process.env.LOCAL_AIDE_IGNORE_QUIET = "1";
    process.env.PROMPT_TRANSLATOR_LORA_STATE_DIR = loraDir;

    const cfg = { ...loadRuntimeConfig({ homeDir: home }), hosts: ["127.0.0.1"], monitorPort: mon.port };

    // Idle local file short-circuits before Monitor /stats.
    writeFileSync(join(loraDir, "training-status.json"), JSON.stringify({ state: "idle", pid: 0 }));
    const rIdle = await checkLockout(cfg);
    assert.equal(rIdle.locked, false);
    assert.equal(monitorHits, 0);

    // Dead PID local file short-circuits as unlocked.
    writeFileSync(join(loraDir, "training-status.json"), JSON.stringify({ state: "running", pid: 99999999 }));
    const rDead = await checkLockout(cfg);
    assert.equal(rDead.locked, false);
    assert.equal(monitorHits, 0);

    // Live PID locks out.
    writeFileSync(
      join(loraDir, "training-status.json"),
      JSON.stringify({ state: "running", stage: "step_40", pid: process.pid })
    );
    const rLive = await checkLockout(cfg);
    assert.equal(rLive.locked, true);
    assert.equal(rLive.code, "locked_out_lora_training");
  });

  it("streams /api/chat with think=false, retries HTTP 400 schema once, maps 503 lockout, and times out stalled streams", async () => {
    const home = mkdtempSync(join(os.tmpdir(), "pt-oll-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    process.env.PROMPT_TRANSLATOR_HOME = home;

    let attempt = 0;
    let seenThinkFalse = false;
    const mock = await startMockServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        attempt += 1;
        const parsed = JSON.parse(body);
        if (parsed.think === false) seenThinkFalse = true;

        if (attempt === 1) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unsupported format schema" }));
          return;
        }
        if (attempt === 2) {
          res.writeHead(200, { "Content-Type": "application/x-ndjson" });
          res.write(`${JSON.stringify({ message: { content: "{\"style\":\"concise\"," }, done: false })}\n`);
          res.end(
            `${JSON.stringify({
              message: {
                content:
                  "\"rewrittenPrompt\":\"Reduce overfitting (prevent memorizing training data).\",\"introducedTerms\":[],\"ambiguities\":[]}",
              },
              done: true,
            })}\n`
          );
          return;
        }
        if (attempt === 3) {
          res.writeHead(503, { "Content-Type": "text/plain" });
          res.end("local-aide disabled: LoRA training active");
          return;
        }
        // Attempt 4: stall stream past hardTimeout.
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        res.write(`${JSON.stringify({ message: { content: "{" }, done: false })}\n`);
      });
    });

    process.env.PROMPT_TRANSLATOR_OLLAMA_URL = mock.url;
    const cfg = { ...loadRuntimeConfig({ homeDir: home }), ollamaTimeoutMs: 1200 };
    const reqBody = buildOllamaChatRequest({
      parsedPrompt: parsePrompt("make training generalize better"),
      workspaceContext: null,
      model: cfg.model,
    });

    const okRes = await callOllamaChat(cfg, reqBody);
    assert.equal(okRes.ok, true);
    assert.equal(seenThinkFalse, true);
    assert.equal(attempt, 2);

    const lockRes = await callOllamaChat(cfg, reqBody);
    assert.equal(lockRes.ok, false);
    assert.equal(lockRes.code, "locked_out_lora_training");

    const timeoutRes = await callOllamaChat({ ...cfg, ollamaTimeoutMs: 250 }, reqBody);
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.code, "timeout");
  });

  it("returns ok:false with invalid_output when Ollama sends empty content and done_reason=load", async () => {
    const home = mkdtempSync(join(os.tmpdir(), "pt-empty-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    process.env.PROMPT_TRANSLATOR_HOME = home;

    const mock = await startMockServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        res.end(
          `${JSON.stringify({
            message: { content: "" },
            done: true,
            done_reason: "load",
          })}\n`
        );
      });
    });

    process.env.PROMPT_TRANSLATOR_OLLAMA_URL = mock.url;
    const cfg = { ...loadRuntimeConfig({ homeDir: home }), ollamaTimeoutMs: 5000 };
    const reqBody = buildOllamaChatRequest({
      parsedPrompt: parsePrompt("make training generalize better"),
      workspaceContext: null,
      model: cfg.model,
    });

    const res = await callOllamaChat(cfg, reqBody);
    assert.equal(res.ok, false);
    assert.equal(res.code, "invalid_output");
    assert.ok(res.reason.includes("empty content"));
  });

  it("allows slow prompt-eval TTFB past connectMs once TCP socket connects", async () => {
    const home = mkdtempSync(join(os.tmpdir(), "pt-ttfb-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));

    const mock = await startMockServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        // Accept TCP immediately, then delay HTTP headers past connectMs (but < hardTimeoutMs).
        setTimeout(() => {
          res.writeHead(200, { "Content-Type": "application/x-ndjson" });
          res.end(
            `${JSON.stringify({
              message: {
                content: JSON.stringify({
                  style: "concise",
                  rewrittenPrompt: "Reduce overfitting (prevent memorizing training data).",
                  introducedTerms: [],
                  ambiguities: [],
                }),
              },
              done: true,
            })}\n`
          );
        }, 3200);
      });
    });

    process.env.PROMPT_TRANSLATOR_OLLAMA_URL = mock.url;
    const cfg = { ...loadRuntimeConfig({ homeDir: home }), ollamaTimeoutMs: 5000 };
    const reqBody = buildOllamaChatRequest({
      parsedPrompt: parsePrompt("make training generalize better"),
      workspaceContext: null,
      model: cfg.model,
    });

    const res = await callOllamaChat(cfg, reqBody);
    assert.equal(res.ok, true);
    assert.ok(res.content.includes("Reduce overfitting"));
  });
});
