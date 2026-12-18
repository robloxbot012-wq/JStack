import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  computeScopeKeys,
  createPendingStore,
  DEFAULT_ANTIGRAVITY_DEDUP_TTL_MS,
} from "../../src/adapters/state-store.mjs";
import { SCHEMA_VERSION, sha256Tag } from "../../src/core/types.mjs";

// Antigravity wakeup deduplication tests use recordAntigravityInput / hasRecentAntigravityInput

const tempDirs = [];
function makeTmpHome() {
  const dir = mkdtempSync(join(os.tmpdir(), "pt-state-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop(), { recursive: true, force: true }); } catch {}
  }
});

describe("state-store", () => {
  it("supports 10 parallel conversation writes without corruption and consumes selectively", async () => {
    const home = makeTmpHome();
    const store = createPendingStore(home);
    const now = Date.now();

    await Promise.all(
      Array.from({ length: 10 }, (_, i) => {
        const req = {
          editor: "cursor",
          conversationId: `conv-${i}`,
          workspaceRoot: "c:\\workspace\\demo",
          cwd: "c:\\workspace\\demo",
          rawPrompt: `prompt ${i}`,
          invocationNum: 0,
          modelName: "auto",
        };
        const keys = computeScopeKeys(req);
        return Promise.resolve().then(() =>
          store.savePending({
            schemaVersion: SCHEMA_VERSION,
            id: `${now + i}_0000000${i}`,
            kind: "translation",
            editor: "cursor",
            convKey: keys.convKey,
            wsKey: keys.wsKey,
            createdAtMs: now + i,
            expiresAtMs: now + 600_000,
            rawPrompt: `prompt ${i}`,
            rawPromptHash: sha256Tag(`prompt ${i}`),
            rewrittenPrompt: `Rewritten prompt ${i}`,
            rewrittenPromptHash: sha256Tag(`Rewritten prompt ${i}`),
            rewrittenWithoutExplanations: `Rewritten prompt ${i}`,
            fallbackMarkerId: null,
          })
        );
      })
    );

    const loaded0 = store.loadPending(
      {
        editor: "cursor",
        conversationId: "conv-0",
        workspaceRoot: "c:\\workspace\\demo",
        cwd: "c:\\workspace\\demo",
        rawPrompt: "",
        invocationNum: 0,
        modelName: "auto",
      },
      now + 100
    );
    assert.ok(loaded0.length >= 1);
    assert.equal(loaded0[0].rawPrompt, "prompt 0");

    store.consumePending(loaded0[0]);

    const loaded1 = store.loadPending(
      {
        editor: "cursor",
        conversationId: "conv-1",
        workspaceRoot: "c:\\workspace\\demo",
        cwd: "c:\\workspace\\demo",
        rawPrompt: "",
        invocationNum: 0,
        modelName: "auto",
      },
      now + 100
    );
    assert.equal(loaded1[0].rawPrompt, "prompt 1");
  });

  it("recovers across conversationId rotation via ws_ directory and ignores expired records", () => {
    const home = makeTmpHome();
    const store = createPendingStore(home);
    const now = Date.now();
    const keys = computeScopeKeys({
      editor: "cursor",
      conversationId: "conv-initial",
      workspaceRoot: "c:\\workspace\\rot",
      cwd: "c:\\workspace\\rot",
      rawPrompt: "",
      invocationNum: 0,
      modelName: "auto",
    });

    store.savePending({
      schemaVersion: SCHEMA_VERSION,
      id: "1000000_aaaaaaaa",
      kind: "translation",
      editor: "cursor",
      convKey: keys.convKey,
      wsKey: keys.wsKey,
      createdAtMs: now,
      expiresAtMs: now + 10_000,
      rawPrompt: "raw",
      rawPromptHash: sha256Tag("raw"),
      rewrittenPrompt: "rewritten",
      rewrittenPromptHash: sha256Tag("rewritten"),
      rewrittenWithoutExplanations: "rewritten",
      fallbackMarkerId: null,
    });

    const rotatedLoad = store.loadPending(
      {
        editor: "cursor",
        conversationId: "conv-rotated",
        workspaceRoot: "c:\\workspace\\rot",
        cwd: "c:\\workspace\\rot",
        rawPrompt: "",
        invocationNum: 0,
        modelName: "auto",
      },
      now + 1000
    );
    assert.equal(rotatedLoad.length, 1);
    assert.equal(rotatedLoad[0].rewrittenPrompt, "rewritten");

    const expiredLoad = store.loadPending(
      {
        editor: "cursor",
        conversationId: "conv-rotated",
        workspaceRoot: "c:\\workspace\\rot",
        cwd: "c:\\workspace\\rot",
        rawPrompt: "",
        invocationNum: 0,
        modelName: "auto",
      },
      now + 20_000
    );
    assert.equal(expiredLoad.length, 0);

    // Trigger lazy GC with a stale file.
    const staleFile = join(store.pendingDir, "conv_stale.json");
    writeFileSync(staleFile, JSON.stringify({ schemaVersion: 1, expiresAtMs: 1 }), "utf8");
    store.savePending({
      schemaVersion: SCHEMA_VERSION,
      id: "1000050_bbbbbbbb",
      kind: "translation",
      editor: "antigravity",
      convKey: "conv_fresh",
      wsKey: null,
      createdAtMs: now + 50,
      expiresAtMs: now + 500_000,
      rawPrompt: "r",
      rawPromptHash: sha256Tag("r"),
      rewrittenPrompt: "rw",
      rewrittenPromptHash: sha256Tag("rw"),
      rewrittenWithoutExplanations: "rw",
      fallbackMarkerId: null,
    });
    assert.equal(existsSync(staleFile), false);
  });

  it("recordAntigravityInput + hasRecentAntigravityInput deduplicates by hash within TTL", () => {
    const home = makeTmpHome();
    const store = createPendingStore(home);
    const now = Date.now();
    const convKey = "conv_test123";
    const hash = sha256Tag("hello world");
    const ttlMs = 5000;

    // Before recording, should return false.
    assert.equal(store.hasRecentAntigravityInput(convKey, hash, now, ttlMs), false);

    // Record the input.
    store.recordAntigravityInput(convKey, hash, now, ttlMs);

    // Matching hash within TTL should return true.
    assert.equal(store.hasRecentAntigravityInput(convKey, hash, now + 1000, ttlMs), true);

    // Different hash should return false.
    const otherHash = sha256Tag("different prompt");
    assert.equal(store.hasRecentAntigravityInput(convKey, otherHash, now + 1000, ttlMs), false);

    // After TTL expiry should return false.
    assert.equal(store.hasRecentAntigravityInput(convKey, hash, now + ttlMs + 1, ttlMs), false);
  });

  it("defaults Antigravity wakeup dedup TTL to 30 minutes and isolates seen_ files from pending approvals", () => {
    assert.equal(DEFAULT_ANTIGRAVITY_DEDUP_TTL_MS, 30 * 60 * 1000);
    const home = makeTmpHome();
    const store = createPendingStore(home);
    const now = Date.now();
    const req = {
      editor: "antigravity",
      conversationId: "conv-ttl-30m",
      workspaceRoot: "c:\\workspace\\demo",
      cwd: "c:\\workspace\\demo",
      rawPrompt: "long technical prompt in train.py",
      invocationNum: 0,
      modelName: "gemini-pro",
    };
    const keys = computeScopeKeys(req);
    const hash = sha256Tag(req.rawPrompt);

    store.savePending({
      schemaVersion: SCHEMA_VERSION,
      id: "seen_rec_1",
      kind: "antigravity_seen_input",
      editor: "antigravity",
      convKey: keys.convKey,
      wsKey: null,
      createdAtMs: now,
      expiresAtMs: now + DEFAULT_ANTIGRAVITY_DEDUP_TTL_MS,
      rawPrompt: "",
      rawPromptHash: hash,
      rewrittenPrompt: "",
      rewrittenPromptHash: "",
      rewrittenWithoutExplanations: "",
      fallbackMarkerId: null,
    });

    // seen_ files should not inflate active pending approval count.
    assert.equal(store.countActivePending(now + 1000), 0);

    // Valid at 29 minutes, expired at 30 minutes + 1ms.
    assert.equal(store.hasRecentAntigravityInput(keys.convKey, hash, now + 29 * 60 * 1000), true);
    assert.equal(
      store.hasRecentAntigravityInput(keys.convKey, hash, now + 30 * 60 * 1000 + 1),
      false
    );

    // loadPending attaches synthetic antigravity_seen_input while unexpired.
    const loadedActive = store.loadPending(req, now + 15 * 60 * 1000);
    assert.equal(
      loadedActive.some((r) => r.kind === "antigravity_seen_input" && r.rawPromptHash === hash),
      true
    );
    const loadedExpired = store.loadPending(req, now + 30 * 60 * 1000 + 1);
    assert.equal(loadedExpired.some((r) => r.kind === "antigravity_seen_input"), false);
  });
});
