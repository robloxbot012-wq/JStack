import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildTelemetryEvent,
  computePercentile,
  summarizeTelemetryEvents,
} from "../../src/core/telemetry.mjs";

describe("telemetry", () => {
  it("enforces closed allowlist so raw prompts, secrets, and URLs never leak", () => {
    const ev = buildTelemetryEvent(
      {
        editor: "antigravity",
        outcome: "auto_apply",
        code: "ok",
        endpointMode: "lan",
        host: "http://user:secret@192.168.137.1:11434/api/chat?token=xyz",
        model: "qwen4-35b-a3b:iq4xs",
        elapsedMs: 1234.6,
        promptLen: 88,
        outputLen: 140,
        doneReason: "stop",
        circuitState: "closed",
        retried: false,
        mode: "backend_silent",
        rawPrompt: "SUPER SECRET PROMPT",
        remoteToken: "gho_secret_token",
      },
      "2026-12-17T00:00:00.000Z"
    );

    const serialized = JSON.stringify(ev);
    assert.ok(!serialized.includes("SUPER SECRET PROMPT"));
    assert.ok(!serialized.includes("gho_secret_token"));
    assert.ok(!serialized.includes("token=xyz"));
    assert.equal(ev.host, "192.168.137.1:11434");
    assert.equal(ev.elapsedMs, 1235);
    assert.equal(ev.mode, "backend_silent");
  });

  it("returns null metrics on empty events and accurate percentiles when populated", () => {
    const empty = summarizeTelemetryEvents([]);
    assert.equal(empty.totalTurns, 0);
    assert.equal(empty.successRate, null);
    assert.equal(empty.p50Ms, null);
    assert.equal(empty.p95Ms, null);

    assert.equal(computePercentile([100, 200, 300, 400, 500], 50), 300);
    assert.equal(computePercentile([100, 200, 300, 400, 500], 95), 500);

    const summary = summarizeTelemetryEvents([
      buildTelemetryEvent({ editor: "antigravity", outcome: "auto_apply", code: "ok", elapsedMs: 1000 }),
      buildTelemetryEvent({ editor: "cursor", outcome: "auto_apply", code: "ok", elapsedMs: 2000, retried: true }),
      buildTelemetryEvent({ editor: "antigravity", outcome: "fallback", code: "timeout", elapsedMs: 5000 }),
      buildTelemetryEvent({ editor: "antigravity", outcome: "pass_through", code: "empty_prompt", elapsedMs: 2 }),
    ]);

    assert.equal(summary.totalTurns, 4);
    assert.equal(summary.successRate, 66.7);
    assert.equal(summary.p50Ms, 2000);
    assert.equal(summary.p95Ms, 5000);
    assert.equal(summary.retriedCount, 1);
    assert.deepEqual(summary.topErrorCodes, [{ code: "timeout", count: 1 }]);
  });
});
