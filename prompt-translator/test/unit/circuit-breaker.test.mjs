import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyTransportFailure,
  createInitialCircuitState,
  evaluateCircuit,
  normalizeCircuitState,
  recordCircuitOutcome,
} from "../../src/core/circuit-breaker.mjs";
import { createCircuitStore } from "../../src/adapters/circuit-store.mjs";

describe("circuit-breaker", () => {
  it("transitions closed -> open -> half_open -> closed and re-opens on probe failure", () => {
    const policy = { failureThreshold: 3, cooldownMs: 60_000, probeLeaseMs: 30_000 };
    let state = createInitialCircuitState(1000);

    state = recordCircuitOutcome(state, { ok: false, transient: true, code: "timeout", host: "h1" }, 1100, policy);
    assert.equal(state.status, "closed");
    assert.equal(state.consecutiveFailures, 1);

    state = recordCircuitOutcome(state, { ok: false, transient: true, code: "timeout", host: "h1" }, 1200, policy);
    assert.equal(state.status, "closed");

    state = recordCircuitOutcome(state, { ok: false, transient: true, code: "timeout", host: "h1" }, 1300, policy);
    assert.equal(state.status, "open");
    assert.equal(state.cooldownUntilMs, 61_300);

    // Fast-fail during cooldown
    const duringCooldown = evaluateCircuit(state, 30_000, policy);
    assert.equal(duringCooldown.allow, false);
    assert.equal(duringCooldown.decision, "fast_fail_open");

    // After cooldown: transition to half_open with probe lease
    const probe = evaluateCircuit(state, 62_000, policy);
    assert.equal(probe.allow, true);
    assert.equal(probe.decision, "allow_probe");
    assert.equal(probe.nextState.status, "half_open");

    // Concurrent hook during probe lease fast-fails
    const concurrent = evaluateCircuit(probe.nextState, 70_000, policy);
    assert.equal(concurrent.allow, false);
    assert.equal(concurrent.decision, "fast_fail_probe_inflight");

    // Probe failure immediately re-opens
    const reopened = recordCircuitOutcome(
      probe.nextState,
      { ok: false, transient: true, code: "http_error", host: "h1" },
      71_000,
      policy
    );
    assert.equal(reopened.status, "open");

    // Probe success resets to closed
    const closed = recordCircuitOutcome(probe.nextState, { ok: true }, 72_000, policy);
    assert.equal(closed.status, "closed");
    assert.equal(closed.consecutiveFailures, 0);
  });

  it("isolates exact lockout codes and HTTP 400 schema errors from tripping the breaker", () => {
    assert.equal(classifyTransportFailure({ ok: false, code: "locked_out_quiet_hours" }), "lockout");
    assert.equal(classifyTransportFailure({ ok: false, code: "locked_out_lora_training" }), "lockout");
    assert.equal(
      classifyTransportFailure({ ok: false, status: 503, rawBody: "local-aide disabled: quiet hours" }),
      "lockout"
    );
    assert.equal(
      classifyTransportFailure({ ok: false, status: 400, rawBody: "invalid json schema format" }),
      "client_schema"
    );
    assert.equal(classifyTransportFailure({ ok: false, code: "invalid_output" }), "client_schema");
    assert.equal(classifyTransportFailure({ ok: false, code: "timeout" }), "transient");

    const state = createInitialCircuitState(1000);
    const unchanged = recordCircuitOutcome(
      state,
      { ok: false, transient: false, code: "locked_out_quiet_hours" },
      2000
    );
    assert.equal(unchanged.status, "closed");
    assert.equal(unchanged.consecutiveFailures, 0);
  });

  it("recovers cleanly from corrupt or missing circuit-breaker.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "pt-cb-"));
    const store = createCircuitStore(dir);
    assert.equal(store.load(1000).status, "closed");

    store.save(normalizeCircuitState({ schemaVersion: 1, status: "open", consecutiveFailures: 3, cooldownUntilMs: 999999 }, 1000));
    assert.equal(store.load(2000).status, "open");

    writeFileSync(store.path, "{not-valid-json", "utf8");
    assert.equal(store.load(3000).status, "closed");
  });
});
