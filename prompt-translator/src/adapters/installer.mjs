import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CURSOR_HOOK_MARKER } from "../core/types.mjs";
import { atomicWriteFileSync, getPromptTranslatorHome, loadRuntimeConfig, updateUserConfig } from "./config.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "..", "..");

export function getDefaultInstallPaths(opts = {}) {
  const userHome = opts.userHome || os.homedir();
  const ptHome = opts.ptHome || getPromptTranslatorHome();
  const repoRoot = opts.repoRoot || REPO_ROOT;
  return {
    ptHome,
    repoRoot,
    antigravityPluginDir: join(userHome, ".gemini", "config", "plugins", "prompt-translator"),
    antigravityMigratedDir: join(userHome, ".gemini", "config", "plugins", "migrated-settings"),
    cursorHooksPath: join(userHome, ".cursor", "hooks.json"),
    cursorMcpPath: join(userHome, ".cursor", "mcp.json"),
    cursorRulePath: join(userHome, ".cursor", "rules", "prompt-translator.mdc"),
    backupsDir: join(ptHome, "backups"),
    binDir: join(ptHome, "bin"),
  };
}

/**
 * Build a Windows cmd.exe /c space-safe command string.
 * Empirical invariant: quoting BOTH nodeExe and a script path with spaces fails under cmd /c.
 * When nodeExe has no whitespace, keep it unquoted and quote scriptPath.
 * When nodeExe contains whitespace, generate a 2-line .cmd shim in a space-free dir (or relative).
 * @param {{ nodeExe: string, scriptPath: string, extraArgs?: string, shimPath: string, relativeShim?: string, dryRun?: boolean }} params
 * @returns {{ command: string, shimCreated: string | null }}
 */
export function buildSpaceSafeCommand({
  nodeExe,
  scriptPath,
  extraArgs = "",
  shimPath,
  relativeShim = null,
  dryRun = false,
}) {
  const suffix = extraArgs ? ` ${extraArgs}` : "";
  if (!/\s/.test(nodeExe)) {
    return {
      command: `${nodeExe} "${scriptPath}"${suffix}`,
      shimCreated: null,
    };
  }

  if (process.platform !== "win32") {
    const posixShim = shimPath.replace(/\.cmd$/i, ".sh");
    const shimBody = `#!/usr/bin/env sh\nexec "${nodeExe}" "${scriptPath}"${suffix} "$@"\n`;
    if (!dryRun) {
      atomicWriteFileSync(posixShim, shimBody);
      try {
        chmodSync(posixShim, 0o755);
      } catch {}
    }
    const invokeTarget = relativeShim && /\s/.test(posixShim) ? relativeShim.replace(/\.cmd$/i, ".sh") : posixShim;
    return {
      command: /\s/.test(invokeTarget) ? `"${invokeTarget}"` : invokeTarget,
      shimCreated: posixShim,
    };
  }

  const shimBody = `@echo off\r\n@"${nodeExe}" "${scriptPath}"${suffix} %*\r\n`;
  if (!dryRun) {
    atomicWriteFileSync(shimPath, shimBody);
  }
  const invokeTarget = relativeShim && /\s/.test(shimPath) ? relativeShim : shimPath;
  return {
    command: /\s/.test(invokeTarget) ? `"${invokeTarget}"` : invokeTarget,
    shimCreated: shimPath,
  };
}

export function isOwnedCursorHookEntry(entry) {
  if (!entry || typeof entry.command !== "string") return false;
  const cmd = entry.command.replace(/\\/g, "/").toLowerCase();
  return (
    cmd.includes(CURSOR_HOOK_MARKER) ||
    cmd.includes("src/cli/hook-cursor.mjs") ||
    cmd.includes("run-cursor-hook.cmd")
  );
}

function saveBackup(backupsDir, prefix, content) {
  mkdirSync(backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = join(backupsDir, `${prefix}-${stamp}.json`);
  atomicWriteFileSync(backupPath, content);
  try {
    const existing = readdirSync(backupsDir)
      .filter((f) => f.startsWith(`${prefix}-`) && f.endsWith(".json"))
      .sort();
    while (existing.length > 5) {
      const oldest = existing.shift();
      if (oldest) unlinkSync(join(backupsDir, oldest));
    }
  } catch {}
  return backupPath;
}

/**
 * Install Antigravity plugin and/or Cursor beforeSubmitPrompt hook atomically and idempotently.
 * @param {{
 *   antigravity?: boolean,
 *   cursor?: boolean,
 *   nodeExe?: string,
 *   userHome?: string,
 *   ptHome?: string,
 *   repoRoot?: string,
 *   dryRun?: boolean
 * }} [opts]
 */
export function installHooks(opts = {}) {
  const doAntigravity = opts.antigravity !== false;
  const doCursor = opts.cursor !== false;
  const dryRun = Boolean(opts.dryRun);
  const nodeExe = opts.nodeExe || process.execPath;
  const paths = getDefaultInstallPaths(opts);

  const summary = {
    ok: true,
    dryRun,
    antigravity: { installed: false, changed: false, path: paths.antigravityPluginDir },
    cursor: { installed: false, changed: false, path: paths.cursorHooksPath, backup: null },
    configPath: join(paths.ptHome, "config.json"),
  };

  // Ensure config.json exists with defaults without overwriting existing user preferences.
  if (!dryRun) {
    const cfg = loadRuntimeConfig({ homeDir: paths.ptHome });
    if (!existsSync(cfg.configPath)) {
      updateUserConfig({}, { homeDir: paths.ptHome });
    }
  }

  if (doAntigravity) {
    const agScript = join(paths.repoRoot, "src", "cli", "hook-antigravity.mjs");
    const agShim = join(paths.antigravityPluginDir, "run-antigravity-hook.cmd");
    const { command } = buildSpaceSafeCommand({
      nodeExe,
      scriptPath: agScript,
      shimPath: agShim,
      relativeShim: ".\\run-antigravity-hook.cmd",
      dryRun,
    });

    const pluginJsonObj = {
      name: "prompt-translator",
      displayName: "Prompt Translator",
      version: "1.0.0",
      description:
        "Translates plain-language prompts into grounded technical instructions via local qwen4 with approval gating and zero-key active-model fallback.",
    };
    const hooksJsonObj = {
      "prompt-translator": {
        enabled: true,
        PreInvocation: [
          {
            type: "command",
            command,
            timeout: 35,
          },
        ],
      },
    };

    const pluginPath = join(paths.antigravityPluginDir, "plugin.json");
    const hooksPath = join(paths.antigravityPluginDir, "hooks.json");
    const nextPlugin = `${JSON.stringify(pluginJsonObj, null, 2)}\n`;
    const nextHooks = `${JSON.stringify(hooksJsonObj, null, 2)}\n`;

    const curPlugin = existsSync(pluginPath) ? readFileSync(pluginPath, "utf8") : null;
    const curHooks = existsSync(hooksPath) ? readFileSync(hooksPath, "utf8") : null;
    const changed = curPlugin !== nextPlugin || curHooks !== nextHooks;

    if (!dryRun && changed) {
      if (curPlugin !== nextPlugin) atomicWriteFileSync(pluginPath, nextPlugin);
      if (curHooks !== nextHooks) atomicWriteFileSync(hooksPath, nextHooks);
    }
    summary.antigravity = { installed: true, changed, path: paths.antigravityPluginDir, command };
  }

  if (doCursor) {
    let rawExisting = null;
    let cursorObj = { version: 1, hooks: {} };
    if (existsSync(paths.cursorHooksPath)) {
      rawExisting = readFileSync(paths.cursorHooksPath, "utf8");
      try {
        const parsed = JSON.parse(rawExisting);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("Cursor hooks.json root must be a JSON object");
        }
        cursorObj = parsed;
      } catch (err) {
        throw new Error(`Refusing to modify malformed Cursor hooks.json (${paths.cursorHooksPath}): ${err.message}`);
      }
    }

    const curHooksMap =
      cursorObj.hooks && typeof cursorObj.hooks === "object" && !Array.isArray(cursorObj.hooks)
        ? { ...cursorObj.hooks }
        : {};
    const existingBefore = Array.isArray(curHooksMap.beforeSubmitPrompt)
      ? curHooksMap.beforeSubmitPrompt
      : [];

    const preserved = existingBefore.filter((entry) => !isOwnedCursorHookEntry(entry));
    const curScript = join(paths.repoRoot, "src", "cli", "hook-cursor.mjs");
    const curShim = join(paths.binDir, "run-cursor-hook.cmd");
    const { command } = buildSpaceSafeCommand({
      nodeExe,
      scriptPath: curScript,
      extraArgs: CURSOR_HOOK_MARKER,
      shimPath: curShim,
      dryRun,
    });

    const ownedEntry = {
      command,
      timeout: 35,
    };

    const nextObj = {
      ...cursorObj,
      version: cursorObj.version ?? 1,
      hooks: {
        ...curHooksMap,
        beforeSubmitPrompt: [...preserved, ownedEntry],
      },
    };

    const nextSerialized = `${JSON.stringify(nextObj, null, 2)}\n`;
    const isEqual =
      rawExisting !== null &&
      JSON.stringify(JSON.parse(rawExisting)) === JSON.stringify(nextObj);

    let backup = null;
    if (!dryRun && !isEqual) {
      if (rawExisting !== null) {
        backup = saveBackup(paths.backupsDir, "cursor-hooks", rawExisting);
      }
      atomicWriteFileSync(paths.cursorHooksPath, nextSerialized);
    }

    // Register prompt-translator MCP server in ~/.cursor/mcp.json for automatic handoff.
    let mcpChanged = false;
    let rawMcp = null;
    let mcpObj = { mcpServers: {} };
    if (existsSync(paths.cursorMcpPath)) {
      rawMcp = readFileSync(paths.cursorMcpPath, "utf8");
      try {
        const parsedMcp = JSON.parse(rawMcp);
        if (parsedMcp && typeof parsedMcp === "object" && !Array.isArray(parsedMcp)) {
          mcpObj = parsedMcp;
        }
      } catch (err) {
        throw new Error(`Refusing to modify malformed Cursor mcp.json (${paths.cursorMcpPath}): ${err.message}`);
      }
    }
    const mcpServers =
      mcpObj.mcpServers && typeof mcpObj.mcpServers === "object" && !Array.isArray(mcpObj.mcpServers)
        ? { ...mcpObj.mcpServers }
        : {};
    const mcpEntry = {
      command: nodeExe,
      args: [join(paths.repoRoot, "src", "cli", "mcp-cursor.mjs")],
    };
    const nextMcpObj = {
      ...mcpObj,
      mcpServers: {
        ...mcpServers,
        "prompt-translator": mcpEntry,
      },
    };
    const mcpEqual =
      rawMcp !== null && JSON.stringify(JSON.parse(rawMcp)) === JSON.stringify(nextMcpObj);
    if (!dryRun && !mcpEqual) {
      if (rawMcp !== null) {
        saveBackup(paths.backupsDir, "cursor-mcp", rawMcp);
      }
      atomicWriteFileSync(paths.cursorMcpPath, `${JSON.stringify(nextMcpObj, null, 2)}\n`);
      mcpChanged = true;
    }

    const ruleContent = [
      "---",
      "description: Read the clarified prompt and the Auto-Graphify delta from prompt-translator before answering a new user prompt.",
      "alwaysApply: true",
      "---",
      "",
      "# Prompt Translator Turn Context",
      "",
      "At the start of a new user message, before answering or calling other tools, call `turn_context` from the `prompt-translator` MCP server once, passing `workspaceRoot`.",
      "- If it returns `[Clarified Prompt]` instructions, treat them as the authoritative clarified meaning of the user's message and execute directly without asking the user to confirm the rewrite.",
      "- If it returns an `[Auto-Graphify Delta]` section, use it as the latest code-graph changes before broad file reads.",
      "- If it returns `NONE` or the tool is unavailable, proceed with the user's raw message normally.",
      "",
    ].join("\n");
    const curRule = existsSync(paths.cursorRulePath) ? readFileSync(paths.cursorRulePath, "utf8") : null;
    const ruleChanged = curRule !== ruleContent;
    if (!dryRun && ruleChanged) {
      atomicWriteFileSync(paths.cursorRulePath, ruleContent);
    }

    summary.cursor = {
      installed: true,
      changed: !isEqual || mcpChanged || ruleChanged,
      path: paths.cursorHooksPath,
      mcpPath: paths.cursorMcpPath,
      rulePath: paths.cursorRulePath,
      backup,
      command,
    };
  }

  return summary;
}

/**
 * Uninstall only prompt-translator registrations while preserving all local-aide hooks.
 * @param {{
 *   antigravity?: boolean,
 *   cursor?: boolean,
 *   purgeState?: boolean,
 *   userHome?: string,
 *   ptHome?: string
 * }} [opts]
 */
export function uninstallHooks(opts = {}) {
  const doAntigravity = opts.antigravity !== false;
  const doCursor = opts.cursor !== false;
  const paths = getDefaultInstallPaths(opts);

  const summary = {
    ok: true,
    antigravityRemoved: false,
    cursorRemoved: false,
    statePurged: false,
  };

  if (doAntigravity && existsSync(paths.antigravityPluginDir)) {
    const pluginPath = join(paths.antigravityPluginDir, "plugin.json");
    if (existsSync(pluginPath)) {
      const pluginData = JSON.parse(readFileSync(pluginPath, "utf8"));
      if (pluginData?.name !== "prompt-translator") {
        throw new Error(`Refusing to remove ${paths.antigravityPluginDir}: unexpected plugin.json name`);
      }
    } else {
      throw new Error(`Refusing to remove ${paths.antigravityPluginDir}: missing plugin.json`);
    }
    rmSync(paths.antigravityPluginDir, { recursive: true, force: true });
    summary.antigravityRemoved = true;
  }

  if (doCursor && existsSync(paths.cursorHooksPath)) {
    const rawExisting = readFileSync(paths.cursorHooksPath, "utf8");
    let cursorObj;
    try {
      cursorObj = JSON.parse(rawExisting);
    } catch (err) {
      throw new Error(`Refusing to modify malformed Cursor hooks.json: ${err.message}`);
    }
    const existingBefore = Array.isArray(cursorObj?.hooks?.beforeSubmitPrompt)
      ? cursorObj.hooks.beforeSubmitPrompt
      : [];
    const filtered = existingBefore.filter((entry) => !isOwnedCursorHookEntry(entry));
    if (filtered.length !== existingBefore.length) {
      saveBackup(paths.backupsDir, "cursor-hooks", rawExisting);
      const nextObj = {
        ...cursorObj,
        hooks: {
          ...cursorObj.hooks,
          beforeSubmitPrompt: filtered,
        },
      };
      atomicWriteFileSync(paths.cursorHooksPath, `${JSON.stringify(nextObj, null, 2)}\n`);
      summary.cursorRemoved = true;
    }
  }

  if (doCursor && existsSync(paths.cursorMcpPath)) {
    const rawMcp = readFileSync(paths.cursorMcpPath, "utf8");
    try {
      const mcpObj = JSON.parse(rawMcp);
      if (mcpObj?.mcpServers && Object.prototype.hasOwnProperty.call(mcpObj.mcpServers, "prompt-translator")) {
        saveBackup(paths.backupsDir, "cursor-mcp", rawMcp);
        const nextServers = { ...mcpObj.mcpServers };
        delete nextServers["prompt-translator"];
        atomicWriteFileSync(
          paths.cursorMcpPath,
          `${JSON.stringify({ ...mcpObj, mcpServers: nextServers }, null, 2)}\n`
        );
        summary.cursorRemoved = true;
      }
    } catch {}
  }

  if (doCursor && existsSync(paths.cursorRulePath)) {
    try {
      unlinkSync(paths.cursorRulePath);
      summary.cursorRemoved = true;
    } catch {}
  }

  if (opts.purgeState && existsSync(paths.ptHome)) {
    rmSync(paths.ptHome, { recursive: true, force: true });
    summary.statePurged = true;
  }

  return summary;
}

/**
 * Read installation status for Antigravity and Cursor without modifying anything.
 */
export function inspectInstallStatus(opts = {}) {
  const paths = getDefaultInstallPaths(opts);
  const cfg = loadRuntimeConfig({ homeDir: paths.ptHome });

  const agPluginPath = join(paths.antigravityPluginDir, "plugin.json");
  const agHooksPath = join(paths.antigravityPluginDir, "hooks.json");
  let agCommand = null;
  let agValid = false;
  if (existsSync(agPluginPath) && existsSync(agHooksPath)) {
    try {
      const p = JSON.parse(readFileSync(agPluginPath, "utf8"));
      const h = JSON.parse(readFileSync(agHooksPath, "utf8"));
      agCommand = h?.["prompt-translator"]?.PreInvocation?.[0]?.command || null;
      agValid = p?.name === "prompt-translator" && typeof agCommand === "string";
    } catch {}
  }

  let cursorInstalled = false;
  let cursorCommand = null;
  let guardReadHookFirst = false;
  let guardReadHookPresent = false;
  if (existsSync(paths.cursorHooksPath)) {
    try {
      const c = JSON.parse(readFileSync(paths.cursorHooksPath, "utf8"));
      const list = Array.isArray(c?.hooks?.beforeSubmitPrompt) ? c.hooks.beforeSubmitPrompt : [];
      const guardIdx = list.findIndex(
        (e) => typeof e?.command === "string" && e.command.toLowerCase().includes("guard-read-hook.mjs")
      );
      const ptIdx = list.findIndex((e) => isOwnedCursorHookEntry(e));
      guardReadHookPresent = guardIdx >= 0;
      cursorInstalled = ptIdx >= 0;
      cursorCommand = ptIdx >= 0 ? list[ptIdx].command : null;
      guardReadHookFirst = !guardReadHookPresent || (cursorInstalled ? guardIdx < ptIdx : true);
    } catch {}
  }

  let cursorMcpInstalled = false;
  if (existsSync(paths.cursorMcpPath)) {
    try {
      const m = JSON.parse(readFileSync(paths.cursorMcpPath, "utf8"));
      cursorMcpInstalled = Boolean(m?.mcpServers?.["prompt-translator"]);
    } catch {}
  }
  const cursorRuleInstalled = existsSync(paths.cursorRulePath);

  return {
    enabled: cfg.enabled,
    model: cfg.model,
    homeDir: paths.ptHome,
    antigravity: {
      installed: agValid,
      pluginDir: paths.antigravityPluginDir,
      command: agCommand,
      migratedSettingsPresent: existsSync(join(paths.antigravityMigratedDir, "hooks.json")),
    },
    cursor: {
      installed: cursorInstalled,
      hooksPath: paths.cursorHooksPath,
      command: cursorCommand,
      guardReadHookPresent,
      guardReadHookFirst,
      mcpInstalled: cursorMcpInstalled,
      ruleInstalled: cursorRuleInstalled,
    },
  };
}
