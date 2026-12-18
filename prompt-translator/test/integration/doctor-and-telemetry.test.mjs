import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { createCircuitStore } from "../../src/adapters/circuit-store.mjs";
import {
  appendTelemetryEvent,
  getMetricsLogPath,
  readTelemetryEvents,
  readTelemetrySummary,
} from "../../src/adapters/telemetry-store.mjs";

const MAIN_CLI = resolve("src/cli/main.mjs");

describe("doctor and telemetry integration", () => {
  it("rotates metrics.jsonl cleanly when exceeding maxBytes and summarizes recent events", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "pt-tel-"));
    for (let i = 0; i < 30; i += 1) {
      appendTelemetryEvent(
        homeDir,
        {
          editor: "antigravity",
          outcome: i % 5 === 0 ? "fallback" : "auto_apply",
          code: i % 5 === 0 ? "timeout" : "ok",
          elapsedMs: 1000 + i * 50,
          promptLen: 120,
          outputLen: 160,
        },
        { maxBytes: 2048, keepLines: 5 }
      );
    }

    const logPath = getMetricsLogPath(homeDir);
    assert.equal(existsSync(logPath), true);
    assert.equal(existsSync(`${logPath}.1`), true);

    const events = readTelemetryEvents(homeDir);
    assert.ok(events.length > 0);
    const summary = readTelemetrySummary(homeDir);
    assert.ok(summary.totalTurns > 0);
    assert.ok(summary.p50Ms >= 1000);
  });

  it("doctor reports open circuit breaker and does not pollute metrics.jsonl during hook probes", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "pt-doc-"));
    const cb = createCircuitStore(homeDir, { failureThreshold: 1, cooldownMs: 60_000, probeLeaseMs: 30_000 });
    cb.recordOutcome({ ok: false, transient: true, code: "timeout", host: "192.168.137.1" }, Date.now());
    assert.equal(cb.load().status, "open");

    const res = spawnSync(process.execPath, [MAIN_CLI, "doctor"], {
      encoding: "utf8",
      env: {
        ...process.env,
        PROMPT_TRANSLATOR_HOME: homeDir,
        LOCAL_AIDE_FORCE_TRAINING: "1",
      },
      windowsHide: true,
    });

    const report = JSON.parse(res.stdout.trim());
    const cbCheck = report.checks.find((c) => c.name === "circuit_breaker");
    assert.ok(cbCheck);
    assert.equal(cbCheck.ok, false);
    assert.equal(report.circuitBreaker.status, "open");
    assert.equal(report.telemetry.totalTurns, 0);
    assert.equal(existsSync(getMetricsLogPath(homeDir)), false);
  });
});
