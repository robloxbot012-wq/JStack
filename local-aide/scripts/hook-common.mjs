/**
 * Shared boundary module for IDE guard/compression hooks.
 * Consolidates CLI arg parsing, opt-out handling, platform JSON emitters,
 * stdin reading, and hard fail-open wall-clock watchdogs.
 */

import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { isTestIsolated, resolveStateDir, writeFileAtomic } from "./runtime-config.mjs";
import { logHookBlock } from "./hook-audit.mjs";

export const OPTOUT_TTL_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_HOOK_DEADLINE_MS = 4200;

export function argVal(flag, def) {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0) {
    const next = process.argv[idx + 1];
    if (next && !next.startsWith("--")) return next;
  }
  const prefix = `${flag}=`;
  const eq = process.argv.find((a) => String(a).startsWith(prefix));
  if (eq) {
    const val = eq.slice(prefix.length).trim();
    if (val) return val;
  }
  return def;
}

export function getHookPlatform() {
  const raw = String(argVal("--platform", "antigravity") || "antigravity").trim().toLowerCase();
  if (raw === "cursor") return "cursor";
  return "antigravity";
}

export function isOptOutText(text) {
  return /^\s*\/local-aide(\b|[\s,.;:!?]|$)/i.test(String(text || ""));
}

export function getOptoutDir() {
  return join(resolveStateDir(), "optout");
}

export function getOptoutKey(payload, platform) {
  const raw = String(payload?.conversationId || payload?.conversation_id || payload?.session_id || platform || "antigravity");
  return raw.replace(/[^a-zA-Z0-9_-]/g, "_") + ".flag";
}

export function pruneStaleDirFiles(dirPath, maxAgeMs) {
  try {
    if (!existsSync(dirPath)) return;
    const now = Date.now();
    for (const name of readdirSync(dirPath)) {
      const full = join(dirPath, name);
      try {
        const st = statSync(full);
        if (st.isFile() && now - st.mtimeMs > maxAgeMs) {
          unlinkSync(full);
        }
      } catch {}
    }
  } catch {}
}

export function checkAndRecordOptout(payload, platform) {
  const text = String(payload?.lastUserInput || payload?.prompt || "");
  const optoutDir = getOptoutDir();
  const flagPath = join(optoutDir, getOptoutKey(payload, platform));

  if (isOptOutText(text)) {
    if (!isTestIsolated()) {
      try {
        mkdirSync(optoutDir, { recursive: true });
        writeFileAtomic(flagPath, new Date().toISOString());
        if (Math.random() < 0.05) pruneStaleDirFiles(optoutDir, OPTOUT_TTL_MS * 2);
      } catch {}
    }
    return true;
  }

  if (existsSync(flagPath)) {
    try {
      if (Date.now() - statSync(flagPath).mtimeMs <= OPTOUT_TTL_MS) return true;
    } catch {}
  }
  return false;
}

export function createHookEmitters({ platform, mode = "guard", hookName = "guard" }) {
  let emitted = false;

  function emitRaw(obj) {
    if (emitted) return;
    emitted = true;
    try {
      process.stdout.write(JSON.stringify(obj) + "\n");
    } catch {}
    process.exit(0);
  }

  function emitAllow(overwrite = null) {
    if (mode === "optout") {
      emitRaw({ continue: true });
    } else if (platform === "cursor") {
      emitRaw({ permission: "allow" });
    } else {
      const out = { decision: "allow" };
      if (overwrite && typeof overwrite === "object") out.overwrite = overwrite;
      emitRaw(out);
    }
  }

  function emitOverwrite(overwrite, tool = "", target = "", reason = "") {
    logHookBlock({ hook: `${hookName}-overwrite`, platform, tool, target, reason });
    emitAllow(overwrite);
  }

  function emitDeny(reason, tool = "", target = "") {
    logHookBlock({ hook: hookName, platform, tool, target, reason });
    if (platform === "cursor") {
      emitRaw({ permission: "deny", agent_message: reason, user_message: reason });
    } else {
      emitRaw({ decision: "deny", reason });
    }
  }

  return { emitAllow, emitOverwrite, emitDeny, emitRaw };
}

/**
 * Run a hook handler with stdin parsing, exception fail-open, and a hard wall-clock deadline.
 */
export function runHookMain(handler, { platform, mode = "guard", hookName = "guard", deadlineMs = DEFAULT_HOOK_DEADLINE_MS, postToolUse = false } = {}) {
  const emitters = createHookEmitters({ platform, mode, hookName });
  const failOpen = () => (postToolUse ? emitters.emitRaw({}) : emitters.emitAllow());

  const timer = setTimeout(() => {
    failOpen();
  }, Math.max(500, Number(deadlineMs) || DEFAULT_HOOK_DEADLINE_MS));
  if (typeof timer.unref === "function") timer.unref();

  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    raw += chunk;
  });
  process.stdin.on("error", () => failOpen());
  process.stdin.on("end", async () => {
    try {
      const payload = JSON.parse(raw || "{}");
      await handler(payload, emitters);
      failOpen();
    } catch {
      failOpen();
    }
  });
}
