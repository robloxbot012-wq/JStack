import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, normalize } from "node:path";
import { sha256Hex } from "../core/types.mjs";
import { atomicWriteFileSync } from "./config.mjs";

const MAX_WS_FILES = 5;
const MAX_GC_UNLINKS = 20;
const ORPHAN_TMP_AGE_MS = 60_000;
export const DEFAULT_ANTIGRAVITY_DEDUP_TTL_MS = 30 * 60 * 1000;

function canonicalRoot(workspaceRoot) {
  if (!workspaceRoot) return "";
  let norm = normalize(String(workspaceRoot).trim()).replace(/[\\/]+$/, "");
  if (process.platform === "win32") norm = norm.toLowerCase();
  return norm;
}

/**
 * Compute isolated conversation and workspace scope keys.
 * @param {import("../core/types.mjs").HookRequest} request
 * @returns {{ convKey: string | null, wsKey: string | null }}
 */
export function computeScopeKeys(request) {
  const editor = request.editor;
  const convId = request.conversationId ? String(request.conversationId).trim() : "";
  const wsRoot = canonicalRoot(request.workspaceRoot || request.cwd || "");
  return {
    convKey: convId ? `conv_${sha256Hex(`${editor}:${convId}`).slice(0, 20)}` : null,
    wsKey: wsRoot ? `ws_${sha256Hex(`${editor}:${wsRoot}`).slice(0, 20)}` : null,
  };
}

function readPendingFile(filePath, nowMs) {
  try {
    if (!existsSync(filePath)) return null;
    const rec = JSON.parse(readFileSync(filePath, "utf8"));
    if (!rec || typeof rec !== "object" || rec.schemaVersion !== 1) return null;
    if (Number(rec.expiresAtMs || 0) <= nowMs) return null;
    return rec;
  } catch {
    return null;
  }
}

function unlinkSafe(filePath) {
  try {
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Create a concurrency-safe pending approval store isolated per conversation
 * and per record ID inside workspace directories.
 * @param {string} homeDir
 */
export function createPendingStore(homeDir) {
  const pendingDir = join(homeDir, "pending");

  function makeRecordId(nowMs) {
    return `${nowMs}_${randomBytes(4).toString("hex")}`;
  }

  function gcBestEffort(nowMs, activeWsKey) {
    let unlinks = 0;
    try {
      if (!existsSync(pendingDir)) return;
      const entries = readdirSync(pendingDir, { withFileTypes: true });
      for (const ent of entries) {
        if (unlinks >= MAX_GC_UNLINKS) break;
        const full = join(pendingDir, ent.name);
        if (ent.isFile() && ent.name.includes(".tmp.")) {
          try {
            if (nowMs - statSync(full).mtimeMs > ORPHAN_TMP_AGE_MS && unlinkSafe(full)) {
              unlinks += 1;
            }
          } catch {}
          continue;
        }
        if (ent.isFile() && ent.name.startsWith("seen_") && ent.name.endsWith(".json")) {
          try {
            const rec = JSON.parse(readFileSync(full, "utf8"));
            if (!rec || typeof rec !== "object" || rec.schemaVersion !== 1 || Number(rec.expiresAtMs || 0) <= nowMs) {
              if (unlinkSafe(full)) unlinks += 1;
            }
          } catch {
            if (unlinkSafe(full)) unlinks += 1;
          }
          continue;
        }
        if (ent.isFile() && ent.name.endsWith(".json")) {
          if (!readPendingFile(full, nowMs) && unlinkSafe(full)) {
            unlinks += 1;
          }
          continue;
        }
        if (ent.isDirectory() && ent.name.startsWith("ws_")) {
          const wsEntries = readdirSync(full, { withFileTypes: true });
          const valid = [];
          for (const sub of wsEntries) {
            if (unlinks >= MAX_GC_UNLINKS) break;
            const subPath = join(full, sub.name);
            if (sub.name.includes(".tmp.")) {
              try {
                if (nowMs - statSync(subPath).mtimeMs > ORPHAN_TMP_AGE_MS && unlinkSafe(subPath)) {
                  unlinks += 1;
                }
              } catch {}
              continue;
            }
            if (!sub.name.endsWith(".json")) continue;
            const rec = readPendingFile(subPath, nowMs);
            if (!rec) {
              if (unlinkSafe(subPath)) unlinks += 1;
            } else {
              valid.push({ path: subPath, createdAtMs: Number(rec.createdAtMs || 0) });
            }
          }
          if (ent.name === activeWsKey && valid.length > MAX_WS_FILES) {
            valid.sort((a, b) => b.createdAtMs - a.createdAtMs);
            for (const stale of valid.slice(MAX_WS_FILES)) {
              if (unlinks >= MAX_GC_UNLINKS) break;
              if (unlinkSafe(stale.path)) unlinks += 1;
            }
          }
        }
      }
    } catch {}
  }

  function readSeenFile(convKey, nowMs) {
    if (!convKey) return null;
    try {
      const filePath = join(pendingDir, `seen_${convKey}.json`);
      if (!existsSync(filePath)) return null;
      const rec = JSON.parse(readFileSync(filePath, "utf8"));
      if (!rec || typeof rec !== "object" || rec.schemaVersion !== 1) return null;
      if (Number(rec.expiresAtMs || 0) <= nowMs) return null;
      return rec;
    } catch {
      return null;
    }
  }

  /**
   * Load unexpired pending records ordered conv_ first, then newest ws_ records.
   * For Antigravity, also attaches any unexpired seen-input record for wakeup dedup.
   * @param {import("../core/types.mjs").HookRequest} request
   * @param {number} nowMs
   * @returns {import("../core/types.mjs").PendingRecord[]}
   */
  function loadPending(request, nowMs) {
    const { convKey, wsKey } = computeScopeKeys(request);
    const results = [];
    const seenIds = new Set();

    if (convKey) {
      const convRec = readPendingFile(join(pendingDir, `${convKey}.json`), nowMs);
      if (convRec) {
        results.push(convRec);
        seenIds.add(convRec.id);
      }
    }

    if (wsKey) {
      const wsDir = join(pendingDir, wsKey);
      if (existsSync(wsDir)) {
        try {
          const files = readdirSync(wsDir).filter((f) => f.endsWith(".json") && !f.includes(".tmp."));
          const wsRecords = [];
          for (const f of files) {
            const rec = readPendingFile(join(wsDir, f), nowMs);
            if (rec && !seenIds.has(rec.id)) {
              wsRecords.push(rec);
            }
          }
          wsRecords.sort((a, b) => Number(b.createdAtMs || 0) - Number(a.createdAtMs || 0));
          for (const rec of wsRecords.slice(0, MAX_WS_FILES)) {
            results.push(rec);
            seenIds.add(rec.id);
          }
        } catch {}
      }
    }

    if (request.editor === "antigravity" && convKey) {
      const seenRec = readSeenFile(convKey, nowMs);
      if (seenRec && typeof seenRec.rawPromptHash === "string" && seenRec.rawPromptHash) {
        results.push({
          schemaVersion: 1,
          id: `seen_${convKey}`,
          kind: "antigravity_seen_input",
          editor: "antigravity",
          convKey,
          wsKey: null,
          createdAtMs: Number(seenRec.createdAtMs || 0),
          expiresAtMs: Number(seenRec.expiresAtMs || 0),
          rawPrompt: "",
          rawPromptHash: seenRec.rawPromptHash,
          rewrittenPrompt: "",
          rewrittenPromptHash: "",
          rewrittenWithoutExplanations: "",
          fallbackMarkerId: null,
        });
      }
    }

    return results;
  }

  /**
   * Atomically persist a pending record to its conv_ file and (when wsKey set) ws_ dir.
   * Seen-input dedup records are persisted in their isolated seen_<convKey>.json slot.
   * @param {import("../core/types.mjs").PendingRecord} record
   */
  function savePending(record, nowMs = Date.now()) {
    if (record && record.kind === "antigravity_seen_input") {
      if (record.convKey && record.rawPromptHash) {
        const createdAt = Number(record.createdAtMs || nowMs);
        const ttlMs =
          Number(record.expiresAtMs) > createdAt
            ? Number(record.expiresAtMs) - createdAt
            : DEFAULT_ANTIGRAVITY_DEDUP_TTL_MS;
        recordAntigravityInput(record.convKey, record.rawPromptHash, createdAt, ttlMs);
        gcBestEffort(nowMs, null);
      }
      return;
    }
    mkdirSync(pendingDir, { recursive: true });
    const serialized = `${JSON.stringify(record, null, 2)}\n`;
    if (record.convKey) {
      atomicWriteFileSync(join(pendingDir, `${record.convKey}.json`), serialized);
    }
    if (record.wsKey) {
      const wsDir = join(pendingDir, record.wsKey);
      mkdirSync(wsDir, { recursive: true });
      atomicWriteFileSync(join(wsDir, `${record.id}.json`), serialized);
    }
    gcBestEffort(nowMs, record.wsKey);
  }

  /**
   * Atomically delete only the matched pending record without disturbing parallel tabs.
   * @param {import("../core/types.mjs").PendingRecord} record
   */
  function consumePending(record) {
    if (!record) return;
    if (record.wsKey && record.id) {
      unlinkSafe(join(pendingDir, record.wsKey, `${record.id}.json`));
    }
    if (record.convKey) {
      const convPath = join(pendingDir, `${record.convKey}.json`);
      try {
        if (existsSync(convPath)) {
          const cur = JSON.parse(readFileSync(convPath, "utf8"));
          if (cur?.id === record.id) {
            unlinkSafe(convPath);
          }
        }
      } catch {}
    }
  }

  /**
   * Count active unexpired pending records for status/doctor output.
   * @param {number} [nowMs]
   */
  function countActivePending(nowMs = Date.now()) {
    let count = 0;
    try {
      if (!existsSync(pendingDir)) return 0;
      const seenIds = new Set();
      for (const ent of readdirSync(pendingDir, { withFileTypes: true })) {
        const full = join(pendingDir, ent.name);
        if (ent.isFile() && ent.name.endsWith(".json") && !ent.name.startsWith("seen_")) {
          const rec = readPendingFile(full, nowMs);
          if (rec && !seenIds.has(rec.id)) {
            seenIds.add(rec.id);
            count += 1;
          }
        } else if (ent.isDirectory() && ent.name.startsWith("ws_")) {
          for (const sub of readdirSync(full)) {
            if (!sub.endsWith(".json") || sub.includes(".tmp.")) continue;
            const rec = readPendingFile(join(full, sub), nowMs);
            if (rec && !seenIds.has(rec.id)) {
              seenIds.add(rec.id);
              count += 1;
            }
          }
        }
      }
    } catch {}
    return count;
  }

  /**
   * Load the newest unexpired cursor_auto_handoff record for MCP retrieval.
   * @param {number} [nowMs]
   * @param {{ conversationId?: string | null, workspaceRoot?: string | null }} [hint]
   * @returns {import("../core/types.mjs").PendingRecord | null}
   */
  function loadNewestCursorHandoff(nowMs = Date.now(), hint = {}) {
    if (hint.conversationId || hint.workspaceRoot) {
      const scoped = loadPending(
        {
          editor: "cursor",
          conversationId: hint.conversationId || null,
          workspaceRoot: hint.workspaceRoot || null,
          cwd: hint.workspaceRoot || null,
          rawPrompt: "",
          invocationNum: 0,
          modelName: null,
        },
        nowMs
      );
      const match = scoped.find((r) => r.kind === "cursor_auto_handoff");
      if (match) return match;
    }

    const all = [];
    try {
      if (!existsSync(pendingDir)) return null;
      for (const ent of readdirSync(pendingDir, { withFileTypes: true })) {
        const full = join(pendingDir, ent.name);
        if (ent.isFile() && ent.name.endsWith(".json") && !ent.name.startsWith("seen_")) {
          const rec = readPendingFile(full, nowMs);
          if (rec && rec.kind === "cursor_auto_handoff") all.push(rec);
        } else if (ent.isDirectory() && ent.name.startsWith("ws_")) {
          for (const sub of readdirSync(full)) {
            if (!sub.endsWith(".json") || sub.includes(".tmp.")) continue;
            const rec = readPendingFile(join(full, sub), nowMs);
            if (rec && rec.kind === "cursor_auto_handoff") all.push(rec);
          }
        }
      }
    } catch {}

    if (all.length === 0) return null;
    all.sort((a, b) => Number(b.createdAtMs || 0) - Number(a.createdAtMs || 0));
    return all[0];
  }

  /**
   * Check if a recent Antigravity input with the same rawPromptHash exists (dedup guard).
   * Defaults to a 30-minute TTL to suppress duplicate background swarm wakeup injections.
   * @param {string} convKey
   * @param {string} rawPromptHash
   * @param {number} [nowMs]
   * @param {number} [ttlMs]
   * @returns {boolean}
   */
  function hasRecentAntigravityInput(
    convKey,
    rawPromptHash,
    nowMs = Date.now(),
    ttlMs = DEFAULT_ANTIGRAVITY_DEDUP_TTL_MS
  ) {
    try {
      const rec = readSeenFile(convKey, nowMs);
      if (!rec) return false;
      if (rec.rawPromptHash !== rawPromptHash) return false;
      if (
        Number.isFinite(ttlMs) &&
        ttlMs > 0 &&
        Number.isFinite(rec.createdAtMs) &&
        Number(rec.createdAtMs) + ttlMs <= nowMs
      ) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Record an Antigravity input to prevent duplicate background-wakeup re-translations.
   * Defaults to a 30-minute TTL.
   * @param {string} convKey
   * @param {string} rawPromptHash
   * @param {number} [nowMs]
   * @param {number} [ttlMs]
   */
  function recordAntigravityInput(
    convKey,
    rawPromptHash,
    nowMs = Date.now(),
    ttlMs = DEFAULT_ANTIGRAVITY_DEDUP_TTL_MS
  ) {
    mkdirSync(pendingDir, { recursive: true });
    const effectiveTtl =
      Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_ANTIGRAVITY_DEDUP_TTL_MS;
    const record = {
      schemaVersion: 1,
      rawPromptHash,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + effectiveTtl,
    };
    atomicWriteFileSync(join(pendingDir, `seen_${convKey}.json`), `${JSON.stringify(record, null, 2)}\n`);
  }

  return {
    pendingDir,
    makeRecordId,
    loadPending,
    savePending,
    consumePending,
    countActivePending,
    loadNewestCursorHandoff,
    hasRecentAntigravityInput,
    recordAntigravityInput,
  };
}
