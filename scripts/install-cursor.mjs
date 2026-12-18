#!/usr/bin/env node
/**
 * Cross-platform JStack-Skills installer & verifier for Cursor (Windows Local & Ubuntu/Linux).
 *
 * Usage:
 *   node scripts/install-cursor.mjs [--verify] [--remote-url https://...] [--remote-token ...] [--mode cloud|local]
 */
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSpaceSafeCommand, isOwnedCursorHookEntry } from "../prompt-translator/src/adapters/installer.mjs";
import { atomicWriteFileSync, getPromptTranslatorHome, updateUserConfig } from "../prompt-translator/src/adapters/config.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

function parseArgs(argv) {
  const opts = { verify: false, remoteUrl: null, remoteToken: null, mode: null, verifyOnly: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--verify") opts.verify = true;
    else if (a === "--verify-only") {
      opts.verify = true;
      opts.verifyOnly = true;
    } else if (a === "--remote-url" && argv[i + 1]) opts.remoteUrl = argv[++i];
    else if (a === "--remote-token" && argv[i + 1]) opts.remoteToken = argv[++i];
    else if (a === "--mode" && argv[i + 1]) opts.mode = argv[++i];
  }
  return opts;
}

function removePathSafe(p) {
  try {
    const st = lstatSync(p);
    if (st.isSymbolicLink() || st.isFile()) {
      rmSync(p, { force: true });
    } else {
      rmSync(p, { recursive: true, force: true });
    }
  } catch {}
}

function linkDir(src, dst) {
  removePathSafe(dst);
  mkdirSync(dirname(dst), { recursive: true });
  if (process.platform === "win32") {
    const res = spawnSync("cmd", ["/c", "mklink", "/J", dst, src], { encoding: "utf8", windowsHide: true });
    if (res.status === 0) return "junction";
    cpSync(src, dst, { recursive: true });
    return "copy";
  }
  try {
    symlinkSync(src, dst, "dir");
    return "symlink";
  } catch {
    cpSync(src, dst, { recursive: true });
    return "copy";
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback;
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function installCursor(opts) {
  const home = os.homedir();
  const croot = join(home, ".cursor");
  mkdirSync(croot, { recursive: true });

  // 1. Register local plugin
  const pluginDst = join(croot, "plugins", "local", "jstack-skills");
  const pluginMode = linkDir(REPO_ROOT, pluginDst);

  // 2. Link all skills (preserving external skills like auto-graphify)
  const skillsSrc = join(REPO_ROOT, "skills");
  const skillsDst = join(croot, "skills");
  mkdirSync(skillsDst, { recursive: true });
  const skillDirs = readdirSync(skillsSrc, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(skillsSrc, d.name, "SKILL.md")))
    .map((d) => d.name)
    .sort();
  for (const name of skillDirs) {
    linkDir(join(skillsSrc, name), join(skillsDst, name));
  }

  // 3. Sync rules/*.mdc
  const rulesSrc = join(REPO_ROOT, "rules");
  const rulesDst = join(croot, "rules");
  mkdirSync(rulesDst, { recursive: true });
  const syncedRules = [];
  for (const f of readdirSync(rulesSrc).filter((x) => x.endsWith(".mdc")).sort()) {
    copyFileSync(join(rulesSrc, f), join(rulesDst, f));
    syncedRules.push(f);
  }

  // 4. Sync agents/*.md
  const agentsSrc = join(REPO_ROOT, "agents");
  const agentsDst = join(croot, "agents");
  mkdirSync(agentsDst, { recursive: true });
  const syncedAgents = [];
  for (const f of readdirSync(agentsSrc).filter((x) => x.endsWith(".md")).sort()) {
    copyFileSync(join(agentsSrc, f), join(agentsDst, f));
    syncedAgents.push(f);
  }

  // 5. Wire prompt-translator beforeSubmitPrompt hook into ~/.cursor/hooks.json (preserving other hooks)
  const ptHome = getPromptTranslatorHome();
  const hooksPath = join(croot, "hooks.json");
  const hooksJson = readJsonSafe(hooksPath, { version: 1, hooks: {} });
  if (!hooksJson.version) hooksJson.version = 1;
  if (!hooksJson.hooks || typeof hooksJson.hooks !== "object") hooksJson.hooks = {};
  const existingBefore = Array.isArray(hooksJson.hooks.beforeSubmitPrompt)
    ? hooksJson.hooks.beforeSubmitPrompt.filter((e) => !isOwnedCursorHookEntry(e))
    : [];

  const hookScript = join(REPO_ROOT, "prompt-translator", "src", "cli", "hook-cursor.mjs");
  const shimName = process.platform === "win32" ? "run-cursor-hook.cmd" : "run-cursor-hook.sh";
  const built = buildSpaceSafeCommand({
    nodeExe: process.execPath,
    scriptPath: hookScript,
    extraArgs: "--prompt-translator-hook",
    shimPath: join(ptHome, "bin", shimName),
  });
  existingBefore.push({ command: built.command, timeout: 35 });
  hooksJson.hooks.beforeSubmitPrompt = existingBefore;
  atomicWriteFileSync(hooksPath, `${JSON.stringify(hooksJson, null, 2)}\n`);

  // 6. Wire prompt-translator MCP server into ~/.cursor/mcp.json (preserving other servers)
  const mcpPath = join(croot, "mcp.json");
  const mcpJson = readJsonSafe(mcpPath, { mcpServers: {} });
  if (!mcpJson.mcpServers || typeof mcpJson.mcpServers !== "object") mcpJson.mcpServers = {};
  const mcpScript = join(REPO_ROOT, "prompt-translator", "src", "cli", "mcp-cursor.mjs");
  mcpJson.mcpServers["prompt-translator"] = {
    command: process.execPath,
    args: [mcpScript],
  };
  atomicWriteFileSync(mcpPath, `${JSON.stringify(mcpJson, null, 2)}\n`);

  // 7. Optional remote/mode patch in ~/.prompt-translator/config.json
  const cfgPatch = {};
  if (opts.remoteUrl) cfgPatch.remoteUrl = opts.remoteUrl;
  if (opts.remoteToken) cfgPatch.remoteToken = opts.remoteToken;
  if (opts.mode) cfgPatch.mode = opts.mode;
  if (Object.keys(cfgPatch).length > 0) {
    updateUserConfig(cfgPatch);
  }

  return {
    platform: process.platform,
    node: process.execPath,
    pluginDst,
    pluginMode,
    skillsLinked: skillDirs.length,
    rulesSynced: syncedRules,
    agentsSynced: syncedAgents,
    hooksPath,
    mcpPath,
  };
}

function verifyStack() {
  const hookScript = join(REPO_ROOT, "prompt-translator", "src", "cli", "hook-cursor.mjs");
  const mcpScript = join(REPO_ROOT, "prompt-translator", "src", "cli", "mcp-cursor.mjs");
  const checks = [];

  // 1. Hook health check
  const hc = spawnSync(process.execPath, [hookScript, "--health-check"], { encoding: "utf8", timeout: 5000 });
  checks.push({
    name: "hook_health_check",
    ok: hc.status === 0 && hc.stdout.trim() === '{"continue":true}',
    detail: hc.stdout.trim() || hc.stderr.trim(),
  });

  // 2. Cloud-mode hook simulation (verifies fast-path fallback + MCP handoff creation without LAN hangs)
  const tmpHome = join(os.tmpdir(), `pt-verify-${process.pid}-${Date.now()}`);
  mkdirSync(tmpHome, { recursive: true });
  try {
    const t0 = Date.now();
    const cloudPayload = JSON.stringify({
      prompt: "please refactor the authentication middleware in src/auth.ts to support refresh token rotation and add unit tests",
      cwd: REPO_ROOT,
      workspace_roots: [REPO_ROOT],
      conversation_id: "verify-cloud-conv",
    });
    const run = spawnSync(process.execPath, [hookScript, "--prompt-translator-hook"], {
      input: cloudPayload,
      encoding: "utf8",
      timeout: 10000,
      env: {
        ...process.env,
        PROMPT_TRANSLATOR_HOME: tmpHome,
        PROMPT_TRANSLATOR_MODE: "cloud",
        LOCAL_AIDE_URL: "",
        PROMPT_TRANSLATOR_OLLAMA_URL: "",
        LOCAL_AIDE_IGNORE_QUIET: "1",
        LOCAL_AIDE_IGNORE_TRAINING: "1",
      },
    });
    const elapsedMs = Date.now() - t0;
    let parsedOut = null;
    try {
      parsedOut = JSON.parse(run.stdout.trim());
    } catch {}
    checks.push({
      name: "cloud_mode_hook_fastpath",
      ok: run.status === 0 && parsedOut?.continue === true && elapsedMs < 3000,
      elapsedMs,
      detail: run.stdout.trim() || run.stderr.trim(),
    });

    // 3. MCP server JSON-RPC handshake + get_translated_prompt handoff retrieval
    const mcpInput = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "get_translated_prompt", arguments: { conversationId: "verify-cloud-conv" } },
      }),
    ].join("\n") + "\n";

    const mcpRun = spawnSync(process.execPath, [mcpScript], {
      input: mcpInput,
      encoding: "utf8",
      timeout: 5000,
      env: { ...process.env, PROMPT_TRANSLATOR_HOME: tmpHome },
    });
    const lines = mcpRun.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    const hasTool = Boolean(lines[1]?.result?.tools?.some((t) => t.name === "get_translated_prompt"));
    const handoffText = lines[2]?.result?.content?.[0]?.text || "";
    checks.push({
      name: "mcp_cursor_handoff",
      ok: mcpRun.status === 0 && hasTool && handoffText.includes("Prompt Translator Fallback"),
      detail: handoffText.slice(0, 140),
    });
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }

  return { ok: checks.every((c) => c.ok), checks };
}

const opts = parseArgs(process.argv.slice(2));
const summary = {};
if (!opts.verifyOnly) {
  summary.install = installCursor(opts);
}
if (opts.verify) {
  summary.verify = verifyStack();
}
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
if (summary.verify && !summary.verify.ok) {
  process.exit(1);
}
