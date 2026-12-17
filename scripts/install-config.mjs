#!/usr/bin/env node
/**
 * Cross-platform, atomic, BOM-free, idempotent IDE configurator for local-aide.
 * Merges ONLY local-aide entries into Cursor and Antigravity configs while
 * preserving all third-party hooks (e.g. hook-cursor.mjs) and MCP servers.
 *
 * Usage:
 *   node scripts/install-config.mjs [--root <dir>] [--node <nodeExe>] [--home <homeDir>] [--cursor-dir <dir>] [--agy-dir <dir>] [--skip-cursor] [--skip-agy]
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileAtomic } from "./runtime-config.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(__dirname, "..");

const LOCAL_AIDE_HOOK_SCRIPT_RX = /(?:^|[\\/ "'])(?:guard-read-hook|guard-write-hook|guard-swarm-hook|guard-command-hook|track-local-call|post-compress-hook)\.mjs(?:["'\s]|$)/i;

function argVal(argv, flag, def = "") {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("--")) return argv[idx + 1];
  const prefix = `${flag}=`;
  const hit = argv.find((a) => String(a).startsWith(prefix));
  return hit ? hit.slice(prefix.length) : def;
}

function readJsonLoose(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback;
    const raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function isLocalAideHookEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (typeof entry.command === "string" && LOCAL_AIDE_HOOK_SCRIPT_RX.test(entry.command)) return true;
  if (Array.isArray(entry.hooks)) {
    return entry.hooks.some((h) => typeof h?.command === "string" && LOCAL_AIDE_HOOK_SCRIPT_RX.test(h.command));
  }
  return false;
}

function renderTemplate(templatePath, nodeExe, rootDir) {
  const raw = readFileSync(templatePath, "utf8").replace(/^\uFEFF/, "");
  const normNode = nodeExe.replace(/\\/g, "/");
  const normRoot = rootDir.replace(/\\/g, "/");
  const replaced = raw
    .replaceAll("{{NODE_EXE}}", normNode)
    .replaceAll("{{LOCAL_AIDE_DIR}}", normRoot);
  return JSON.parse(replaced);
}

function copyIfExists(src, dst) {
  if (!existsSync(src)) return false;
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(src, dst);
  return true;
}

export function configureCursor({ rootDir, nodeExe, cursorDir }) {
  mkdirSync(cursorDir, { recursive: true });
  copyIfExists(join(rootDir, "rules", "local-aide.mdc"), join(cursorDir, "rules", "local-aide.mdc"));
  copyIfExists(join(rootDir, "agents", "local-worker.md"), join(cursorDir, "agents", "local-worker.md"));
  copyIfExists(join(rootDir, "skills", "local-aide", "SKILL.md"), join(cursorDir, "skills", "local-aide", "SKILL.md"));

  // Merge ~/.cursor/mcp.json (preserve every other MCP server)
  const mcpPath = join(cursorDir, "mcp.json");
  const mcp = readJsonLoose(mcpPath, {});
  if (!mcp.mcpServers || typeof mcp.mcpServers !== "object") mcp.mcpServers = {};
  mcp.mcpServers["local-aide"] = {
    command: nodeExe,
    args: [join(rootDir, "scripts", "local-aide-mcp.mjs")],
    env: { LOCAL_AIDE_PLATFORM: "cursor" },
  };
  writeFileAtomic(mcpPath, JSON.stringify(mcp, null, 2) + "\n");

  // Merge ~/.cursor/hooks.json (preserve every third-party hook such as hook-cursor.mjs)
  const hooksPath = join(cursorDir, "hooks.json");
  const existingHooks = readJsonLoose(hooksPath, { version: 1, hooks: {} });
  if (!existingHooks.version) existingHooks.version = 1;
  if (!existingHooks.hooks || typeof existingHooks.hooks !== "object") existingHooks.hooks = {};

  const tpl = renderTemplate(join(rootDir, "hooks", "cursor-hooks.json"), nodeExe, rootDir);
  for (const [eventName, desiredList] of Object.entries(tpl.hooks || {})) {
    const prev = Array.isArray(existingHooks.hooks[eventName]) ? existingHooks.hooks[eventName] : [];
    const preserved = prev.filter((e) => !isLocalAideHookEntry(e));
    existingHooks.hooks[eventName] = [...preserved, ...desiredList];
  }
  writeFileAtomic(hooksPath, JSON.stringify(existingHooks, null, 2) + "\n");
  return { mcpPath, hooksPath };
}

export function configureAntigravity({ rootDir, nodeExe, agyDir }) {
  mkdirSync(agyDir, { recursive: true });
  copyIfExists(join(rootDir, "rules", "local-aide.md"), join(agyDir, "rules", "local-aide.md"));
  copyIfExists(join(rootDir, "agents", "local-worker.md"), join(agyDir, "agents", "local-worker.md"));
  copyIfExists(join(rootDir, "skills", "local-aide", "SKILL.md"), join(agyDir, "skills", "local-aide", "SKILL.md"));

  // Merge mcp_config.json (preserve other MCP servers and register consolidated v4 tools)
  const mcpPath = join(agyDir, "mcp_config.json");
  const mcp = readJsonLoose(mcpPath, {});
  if (!mcp.mcpServers || typeof mcp.mcpServers !== "object") mcp.mcpServers = {};
  mcp.mcpServers["local-aide"] = {
    command: nodeExe,
    args: [join(rootDir, "scripts", "local-aide-mcp.mjs")],
    env: { LOCAL_AIDE_PLATFORM: "antigravity" },
    tools: {
      local_analyze: { eager: true },
      local_execute: { eager: true },
      local_agent: { eager: true },
    },
  };
  writeFileAtomic(mcpPath, JSON.stringify(mcp, null, 2) + "\n");

  // Merge hooks.json (replace only local-aide-* keys; preserve all third-party hook groups)
  const hooksPath = join(agyDir, "hooks.json");
  const existingHooks = readJsonLoose(hooksPath, {});
  const tpl = renderTemplate(join(rootDir, "hooks", "antigravity-hooks.json"), nodeExe, rootDir);
  for (const key of Object.keys(existingHooks)) {
    if (key.startsWith("local-aide-")) delete existingHooks[key];
  }
  for (const [key, val] of Object.entries(tpl)) {
    existingHooks[key] = val;
  }
  writeFileAtomic(hooksPath, JSON.stringify(existingHooks, null, 2) + "\n");
  return { mcpPath, hooksPath };
}

export function runInstallConfig(argv = process.argv.slice(2)) {
  const rootDir = resolve(argVal(argv, "--root", DEFAULT_ROOT));
  const nodeExe = argVal(argv, "--node", process.execPath);
  const home = resolve(argVal(argv, "--home", homedir()));
  const cursorDir = resolve(argVal(argv, "--cursor-dir", join(home, ".cursor")));
  const agyDir = resolve(argVal(argv, "--agy-dir", join(home, ".gemini", "config", "plugins", "migrated-settings")));
  const skipCursor = argv.includes("--skip-cursor");
  const skipAgy = argv.includes("--skip-agy");
  const forceAll = argv.includes("--force");

  const configured = [];
  if (!skipCursor && (forceAll || existsSync(cursorDir) || argv.includes("--cursor-dir"))) {
    configured.push({ ide: "cursor", ...configureCursor({ rootDir, nodeExe, cursorDir }) });
  }
  if (!skipAgy && (forceAll || existsSync(agyDir) || argv.includes("--agy-dir"))) {
    configured.push({ ide: "antigravity", ...configureAntigravity({ rootDir, nodeExe, agyDir }) });
  }
  return configured;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const res = runInstallConfig(process.argv.slice(2));
  process.stdout.write(`INSTALL_CONFIG_OK (${res.map((r) => r.ide).join(", ") || "none"})\n`);
}
