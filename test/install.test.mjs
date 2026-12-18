// Comprehensive sandbox test suite for the unified J-Stack installer (scripts/install.mjs).
// NEVER touches real user HOME (~/.cursor, ~/.gemini, ~/.claude, ~/.codex), real registry, or real pip.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { loadRuntimeConfig } from "../prompt-translator/src/adapters/config.mjs";
import { HOST_IDS, loadLocalConfig, REPO_ROOT } from "../scripts/lib/local-config.mjs";
import { sha256 } from "../scripts/lib/ops.mjs";
import { lintRenderedContent } from "../scripts/lib/render.mjs";

const INSTALLER = join(REPO_ROOT, "scripts", "install.mjs");
const localCfg = loadLocalConfig();
const PYTHON = localCfg.python;
const tempDirs = [];

function mkTemp(prefix) {
  const dir = mkdtempSync(join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function runInstaller(args) {
  const res = spawnSync(process.execPath, [INSTALLER, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    windowsHide: true,
  });
  return res;
}

function parseToml(filePath) {
  const res = spawnSync(
    PYTHON,
    ["-c", "import json, sys, tomllib; print(json.dumps(tomllib.load(open(sys.argv[1], 'rb'))))", filePath],
    { encoding: "utf8", windowsHide: true }
  );
  assert.equal(res.status, 0, `tomllib failed on ${filePath}: ${res.stderr || res.stdout}`);
  return JSON.parse(res.stdout);
}

function createDirJunction(target, linkPath) {
  mkdirSync(resolve(linkPath, ".."), { recursive: true });
  symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

describe("J-Stack unified installer (sandbox --home)", () => {
  it("dry-run plans all 4 hosts without writing any files", () => {
    const tmpHome = mkTemp("jstack-dryrun-");
    const res = runInstaller(["--target", "all", "--home", tmpHome, "--dry-run", "--json"]);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const out = JSON.parse(res.stdout);
    assert.deepEqual(out.results.map((r) => r.host), [...HOST_IDS]);
    for (const r of out.results) {
      assert.equal(r.dryRun, true);
      assert.ok(r.opCount > 600, `${r.host} expected > 600 ops, got ${r.opCount}`);
      assert.equal(r.registryChanges, 0, "sandbox must never plan registry changes");
      assert.equal(r.pipChange, false, "sandbox must never plan pip changes");
    }
    assert.deepEqual(readdirSync(tmpHome), [], "dry-run must not create any files in --home");
  });

  it("applies cleanly across all 4 hosts, preserves user state, migrates junctions, is idempotent, verifies, and rolls back byte-exact", () => {
    const tmpHome = mkTemp("jstack-full-");
    const externalTargets = mkTemp("jstack-ext-targets-");

    // External targets for junctions (must remain completely untouched after migration!)
    const arenaTarget = join(externalTargets, "old-arena-skill");
    mkdirSync(arenaTarget, { recursive: true });
    writeFileSync(join(arenaTarget, "SKILL.md"), "# Old Arena Skill\n", "utf8");
    writeFileSync(join(arenaTarget, "do-not-delete.txt"), "precious-target-data", "utf8");

    const legacyPluginTarget = join(externalTargets, "old-jstack-plugin");
    mkdirSync(legacyPluginTarget, { recursive: true });
    writeFileSync(join(legacyPluginTarget, "sentinel.txt"), "plugin-target-intact", "utf8");

    // Pre-seed user files across all 4 hosts
    const preSeeded = new Map();
    const seedFile = (relPath, content) => {
      const abs = join(tmpHome, relPath);
      mkdirSync(resolve(abs, ".."), { recursive: true });
      writeFileSync(abs, content, "utf8");
      preSeeded.set(abs, Buffer.from(content, "utf8"));
      return abs;
    };

    const cursorMcp = seedFile(
      ".cursor/mcp.json",
      JSON.stringify(
        {
          mcpServers: {
            "my-user-mcp": { command: "npx", args: ["-y", "user-server"] },
            "local-aide": { command: "C:\\old\\node.exe", args: ["C:\\old\\local-aide-mcp.mjs"] },
          },
        },
        null,
        2
      ) + "\n"
    );
    const cursorHooks = seedFile(
      ".cursor/hooks.json",
      JSON.stringify(
        {
          version: 1,
          hooks: {
            preToolUse: [
              { command: "echo my-custom-user-hook", matcher: "^Shell$", timeout: 5 },
              { command: "\"C:\\old\\node.exe\" \"C:\\old\\guard-read-hook.mjs\" --platform cursor", matcher: "^Read$", timeout: 5 },
            ],
            customUserEvent: [{ command: "echo keep-me", timeout: 2 }],
          },
        },
        null,
        2
      ) + "\n"
    );
    const claudeSettings = seedFile(
      ".claude/settings.json",
      JSON.stringify(
        {
          theme: "dark",
          permissions: { allow: ["Bash(git status)"] },
          hooks: {
            PreToolUse: [
              { matcher: "^Bash$", hooks: [{ type: "command", command: "echo user-claude-hook", timeout: 5 }] },
            ],
          },
        },
        null,
        2
      ) + "\n"
    );
    const claudeJson = seedFile(
      ".claude.json",
      JSON.stringify(
        {
          numStartups: 42,
          mcpServers: {
            "user-claude-mcp": { command: "uvx", args: ["mcp-server-git"] },
          },
        },
        null,
        2
      ) + "\n"
    );
    const claudeMd = seedFile(".claude/CLAUDE.md", "# My Personal Claude Rules\nKeep this paragraph untouched.\n");
    const codexToml = seedFile(".codex/config.toml", 'model = "gpt-5"\n\n[profiles.fast]\napproval_policy = "never"\n');
    const codexAgentsMd = seedFile(".codex/AGENTS.md", "# My Codex Instructions\nKeep this section untouched.\n");

    // Antigravity existing plugins (4 to retire + 2 to keep untouched) and 2 skills to retire
    for (const name of ["migrated-settings", "auto-graphify", "prompt-translator", "pstack", "gmail", "swarm"]) {
      seedFile(`.gemini/config/plugins/${name}/marker.txt`, `plugin:${name}`);
    }
    for (const name of ["newproject", "persistent"]) {
      seedFile(`.gemini/config/skills/${name}/SKILL.md`, `old-skill:${name}`);
    }

    // Cursor pre-existing junctions: 1 skill junction + 2 legacy plugin junctions
    const cursorArenaJunction = join(tmpHome, ".cursor", "skills", "arena");
    createDirJunction(arenaTarget, cursorArenaJunction);
    const cursorLegacy1 = join(tmpHome, ".cursor", "plugins", "local", "jstack");
    const cursorLegacy2 = join(tmpHome, ".cursor", "plugins", "local", "jstack-skills");
    createDirJunction(legacyPluginTarget, cursorLegacy1);
    createDirJunction(legacyPluginTarget, cursorLegacy2);

    // --- 1. First install ---
    const apply1 = runInstaller(["--target", "all", "--home", tmpHome, "--json"]);
    assert.equal(apply1.status, 0, `apply1 failed: ${apply1.stderr}`);
    const out1 = JSON.parse(apply1.stdout);
    for (const r of out1.results) {
      assert.equal(r.skipped, false, `${r.host} should apply ops on first run`);
      assert.ok(r.opCount > 600, `${r.host} expected > 600 applied ops`);
      assert.ok(existsSync(r.manifestPath), `manifest missing for ${r.host}`);
    }

    // --- 2. Verify pre-seeded user entries survived & J-Stack entries match host schemas ---
    // Antigravity
    const agPluginDir = join(tmpHome, ".gemini", "config", "plugins", "jstack");
    const agMcp = JSON.parse(readFileSync(join(agPluginDir, "mcp_config.json"), "utf8"));
    assert.equal(agMcp.mcpServers["local-aide"].env.LOCAL_AIDE_PLATFORM, "antigravity");
    assert.equal(agMcp.mcpServers["local-aide"].env.LOCAL_AIDE_STATE_DIR, localCfg.localAide.stateDir);
    assert.equal(agMcp.mcpServers["local-aide"].tools.local_analyze.eager, true);
    assert.equal(agMcp.mcpServers["local-aide"].tools.local_execute.eager, true);
    assert.equal(agMcp.mcpServers["local-aide"].tools.local_agent.eager, true);
    const agHooks = JSON.parse(readFileSync(join(agPluginDir, "hooks.json"), "utf8"));
    assert.equal(agHooks["graphify-session-start"].SessionStart[0].type, "command");
    assert.equal(agHooks["local-aide-read-guard"].PreToolUse[0].matcher, "^(read_file|view_file)$");
    assert.equal(agHooks["local-aide-read-guard"].PreToolUse[0].hooks[0].type, "command");
    assert.equal(JSON.parse(readFileSync(join(agPluginDir, "plugin.json"), "utf8")).name, "jstack");
    assert.equal(JSON.parse(readFileSync(join(agPluginDir, "swarm-config.json"), "utf8")).localAgentsFirst, 5);
    // Retired plugins moved, gmail & swarm untouched
    for (const retired of ["migrated-settings", "auto-graphify", "prompt-translator", "pstack"]) {
      assert.equal(existsSync(join(tmpHome, ".gemini", "config", "plugins", retired)), false, `${retired} should be retired`);
    }
    for (const retiredSkill of ["newproject", "persistent"]) {
      assert.equal(existsSync(join(tmpHome, ".gemini", "config", "skills", retiredSkill)), false, `${retiredSkill} should be retired`);
    }
    assert.equal(readFileSync(join(tmpHome, ".gemini", "config", "plugins", "gmail", "marker.txt"), "utf8"), "plugin:gmail");
    assert.equal(readFileSync(join(tmpHome, ".gemini", "config", "plugins", "swarm", "marker.txt"), "utf8"), "plugin:swarm");
    assert.equal(existsSync(join(agPluginDir, "rules", "prompt-translator.md")), false, "prompt-translator rule is Cursor-only");
    assert.match(readFileSync(join(agPluginDir, "rules", "dual-output-bro.md"), "utf8"), /`ask_question`/);

    // Cursor
    const cuMcpObj = JSON.parse(readFileSync(cursorMcp, "utf8"));
    assert.deepEqual(cuMcpObj.mcpServers["my-user-mcp"], { command: "npx", args: ["-y", "user-server"] });
    assert.equal(cuMcpObj.mcpServers["local-aide"].env.LOCAL_AIDE_PLATFORM, "cursor");
    const deltaEnvRaw = cuMcpObj.mcpServers["prompt-translator"].env.PROMPT_TRANSLATOR_GRAPHIFY_DELTA_CMD;
    const deltaCmd = JSON.parse(deltaEnvRaw);
    assert.equal(deltaCmd[0], PYTHON);
    assert.equal(deltaCmd[1], "-S");
    assert.ok(deltaCmd[2].endsWith(join("graphify", "graphify", "auto", "hook_fastpath.py")));
    assert.deepEqual(deltaCmd.slice(3), ["delta", "--workspace", "{workspaceRoot}", "--host", "cursor"]);
    // Verify prompt-translator's loadRuntimeConfig actually picks up that env var
    const prevEnv = process.env.PROMPT_TRANSLATOR_GRAPHIFY_DELTA_CMD;
    try {
      process.env.PROMPT_TRANSLATOR_GRAPHIFY_DELTA_CMD = deltaEnvRaw;
      const loadedPtCfg = loadRuntimeConfig({ homeDir: join(tmpHome, ".pt-empty") });
      assert.deepEqual(loadedPtCfg.graphifyDeltaCommand, deltaCmd);
    } finally {
      if (prevEnv === undefined) delete process.env.PROMPT_TRANSLATOR_GRAPHIFY_DELTA_CMD;
      else process.env.PROMPT_TRANSLATOR_GRAPHIFY_DELTA_CMD = prevEnv;
    }

    const cuHooksObj = JSON.parse(readFileSync(cursorHooks, "utf8"));
    assert.ok(cuHooksObj.hooks.preToolUse.some((h) => h.command === "echo my-custom-user-hook"), "user cursor hook preserved");
    assert.deepEqual(cuHooksObj.hooks.customUserEvent, [{ command: "echo keep-me", timeout: 2 }]);
    assert.equal(
      cuHooksObj.hooks.preToolUse.filter((h) => h.command.includes("guard-read-hook.mjs")).length,
      1,
      "old jstack hook must be replaced, not duplicated"
    );
    // Junction migration: arena is now a real directory copy, target untouched
    assert.equal(lstatSync(cursorArenaJunction).isSymbolicLink(), false, "arena skill junction must be replaced by copy");
    assert.equal(lstatSync(cursorArenaJunction).isDirectory(), true);
    assert.equal(readFileSync(join(arenaTarget, "do-not-delete.txt"), "utf8"), "precious-target-data");
    assert.equal(existsSync(cursorLegacy1), false, "legacy cursor plugin jstack removed");
    assert.equal(existsSync(cursorLegacy2), false, "legacy cursor plugin jstack-skills removed");
    assert.equal(readFileSync(join(legacyPluginTarget, "sentinel.txt"), "utf8"), "plugin-target-intact");
    const cuDualRule = readFileSync(join(tmpHome, ".cursor", "rules", "dual-output-bro.mdc"), "utf8");
    assert.match(cuDualRule, /^---\n[\s\S]*alwaysApply: true\n---/);
    assert.match(cuDualRule, /`AskQuestion`/);
    assert.equal(existsSync(join(tmpHome, ".cursor", "rules", "prompt-translator.mdc")), true);

    // Claude Code
    const clSettingsObj = JSON.parse(readFileSync(claudeSettings, "utf8"));
    assert.equal(clSettingsObj.theme, "dark");
    assert.ok(clSettingsObj.hooks.PreToolUse.some((g) => g.hooks[0].command === "echo user-claude-hook"));
    assert.equal("matcher" in clSettingsObj.hooks.SessionStart[0], false, "null matcher must be omitted in Claude settings");
    assert.equal("matcher" in clSettingsObj.hooks.UserPromptSubmit[0], false);
    assert.equal(typeof clSettingsObj.hooks.PreToolUse.find((g) => g.hooks[0].command.includes("guard-read-hook")).matcher, "string");
    const clJsonObj = JSON.parse(readFileSync(claudeJson, "utf8"));
    assert.equal(clJsonObj.numStartups, 42);
    assert.deepEqual(clJsonObj.mcpServers["user-claude-mcp"], { command: "uvx", args: ["mcp-server-git"] });
    assert.equal(clJsonObj.mcpServers["local-aide"].env.LOCAL_AIDE_PLATFORM, "claude");
    const clMdText = readFileSync(claudeMd, "utf8");
    assert.ok(clMdText.includes("# My Personal Claude Rules\nKeep this paragraph untouched."));
    assert.match(clMdText, /`AskUserQuestion`/);
    assert.equal(clMdText.includes("turn_context"), false, "Cursor-only prompt-translator rule must not be in CLAUDE.md");

    // Codex
    const cxTomlParsed = parseToml(codexToml);
    assert.equal(cxTomlParsed.model, "gpt-5");
    assert.equal(cxTomlParsed.profiles.fast.approval_policy, "never");
    assert.equal(cxTomlParsed.mcp_servers["local-aide"].command, localCfg.node);
    assert.equal(cxTomlParsed.mcp_servers["local-aide"].env.LOCAL_AIDE_PLATFORM, "codex");
    assert.equal(cxTomlParsed.mcp_servers["local-aide"].env.LOCAL_AIDE_STATE_DIR, localCfg.localAide.stateDir);
    const cxTomlRaw = readFileSync(codexToml, "utf8");
    assert.ok(cxTomlRaw.includes("# >>> jstack") && cxTomlRaw.includes("# <<< jstack"));
    const cxHooksObj = JSON.parse(readFileSync(join(tmpHome, ".codex", "hooks.json"), "utf8"));
    assert.ok(cxHooksObj.hooks.PreToolUse[0].hooks[0].commandWindows);
    assert.equal(cxHooksObj.hooks.PreToolUse[0].hooks[0].command, cxHooksObj.hooks.PreToolUse[0].hooks[0].commandWindows);
    const cxAgentsDir = join(tmpHome, ".codex", "agents");
    const cxAgentFiles = readdirSync(cxAgentsDir).filter((f) => f.endsWith(".toml")).sort();
    assert.deepEqual(cxAgentFiles, ["comment-sicko.toml", "local-worker.toml", "poteto-agent.toml"]);
    for (const f of cxAgentFiles) {
      const parsed = parseToml(join(cxAgentsDir, f));
      assert.equal(typeof parsed.name, "string");
      assert.equal(typeof parsed.description, "string");
      assert.ok(typeof parsed.developer_instructions === "string" && parsed.developer_instructions.length > 20);
    }
    const cxAgentsMdText = readFileSync(codexAgentsMd, "utf8");
    assert.ok(cxAgentsMdText.includes("# My Codex Instructions\nKeep this section untouched."));
    assert.ok(cxAgentsMdText.includes("ask in plain text and stop"));
    assert.equal(cxAgentsMdText.includes("turn_context"), false);

    // --- 3. Second run idempotency: MUST produce 0 ops ---
    const apply2 = runInstaller(["--target", "all", "--home", tmpHome, "--json"]);
    assert.equal(apply2.status, 0, `apply2 failed: ${apply2.stderr}`);
    const out2 = JSON.parse(apply2.stdout);
    for (const r of out2.results) {
      assert.equal(r.opCount, 0, `${r.host} second run must have 0 ops, got ${r.opCount}`);
      assert.equal(r.skipped, true);
    }

    // --- 4. Verify CLI ---
    const verifyRes = runInstaller(["--target", "all", "--home", tmpHome, "--verify", "--json"]);
    assert.equal(verifyRes.status, 0, `verify failed: ${verifyRes.stdout}\n${verifyRes.stderr}`);
    const verifyOut = JSON.parse(verifyRes.stdout);
    assert.equal(verifyOut.ok, true, JSON.stringify(verifyOut, null, 2));
    for (const r of verifyOut.results) {
      assert.equal(r.ok, true);
      assert.equal(r.checks.find((c) => c.name === "skills_count").count, 68);
      assert.equal(r.checks.find((c) => c.name === "agents_count").count, 3);
      assert.deepEqual(r.errors, []);
    }

    // --- 5. Rollback all: byte-exact restoration of pre-seeded state ---
    const rbRes = runInstaller(["--rollback", "all", "--home", tmpHome, "--json"]);
    assert.equal(rbRes.status, 0, `rollback failed: ${rbRes.stderr}`);

    for (const [absPath, expectedBytes] of preSeeded.entries()) {
      assert.ok(existsSync(absPath), `pre-seeded file missing after rollback: ${absPath}`);
      const actualBytes = readFileSync(absPath);
      assert.ok(actualBytes.equals(expectedBytes), `rollback byte mismatch for ${absPath}`);
    }
    assert.equal(existsSync(join(agPluginDir, "plugin.json")), false, "jstack plugin.json should be removed on rollback");
    assert.equal(lstatSync(cursorArenaJunction).isSymbolicLink(), true, "arena junction must be restored on rollback");
    assert.equal(resolve(readlinkSync(cursorArenaJunction)), resolve(arenaTarget));
    assert.equal(lstatSync(cursorLegacy1).isSymbolicLink(), true, "legacy cursor plugin junction restored on rollback");
    assert.equal(lstatSync(cursorLegacy2).isSymbolicLink(), true, "legacy cursor plugin junction restored on rollback");
  });

  it("prunes unmodified stale files from previous manifest and spares user-modified stale files", () => {
    const tmpHome = mkTemp("jstack-stale-");
    const first = runInstaller(["--target", "cursor", "--home", tmpHome, "--json"]);
    assert.equal(first.status, 0, first.stderr);

    const statePath = join(tmpHome, ".jstack", "state", "install-cursor.json");
    const manifest = JSON.parse(readFileSync(statePath, "utf8"));

    const staleClean = join(tmpHome, ".cursor", "skills", "retired-skill", "SKILL.md");
    const staleDirty = join(tmpHome, ".cursor", "skills", "edited-skill", "SKILL.md");
    mkdirSync(resolve(staleClean, ".."), { recursive: true });
    mkdirSync(resolve(staleDirty, ".."), { recursive: true });
    writeFileSync(staleClean, "# Unmodified stale skill\n", "utf8");
    writeFileSync(staleDirty, "# User modified this file!\n", "utf8");

    manifest.managedFiles[staleClean] = sha256("# Unmodified stale skill\n");
    manifest.managedFiles[staleDirty] = sha256("# Original content before user edit\n");
    writeFileSync(statePath, JSON.stringify(manifest, null, 2), "utf8");

    const second = runInstaller(["--target", "cursor", "--home", tmpHome, "--json"]);
    assert.equal(second.status, 0, second.stderr);
    const out2 = JSON.parse(second.stdout).results[0];
    assert.equal(out2.opCount, 1, "only unmodified stale file should be removed");
    assert.equal(existsSync(staleClean), false, "unmodified stale file must be pruned");
    assert.equal(existsSync(staleDirty), true, "user-modified stale file must be spared");
    assert.ok(out2.warnings.some((w) => w.includes("edited-skill")), "warning must name spared file");

    // Next run must converge to 0 ops
    const third = runInstaller(["--target", "cursor", "--home", tmpHome, "--json"]);
    assert.equal(third.status, 0, third.stderr);
    assert.equal(JSON.parse(third.stdout).results[0].opCount, 0);
  });

  it("built-in lint catches unrendered placeholders and foreign tool names per host", () => {
    assert.deepEqual(lintRenderedContent("antigravity", "ok.md", "Use `ask_question` and `update_steps`."), []);
    assert.ok(lintRenderedContent("antigravity", "bad.md", "Use `AskQuestion`.").length === 1);
    assert.ok(lintRenderedContent("cursor", "bad.md", "Use `ask_question` and `invoke_subagent`.").length === 1);
    assert.ok(lintRenderedContent("claude", "bad.md", "Use `AskQuestion` or `update_focus`.").length === 1);
    assert.ok(lintRenderedContent("codex", "bad.md", "Use `TodoWrite` with `run_in_background: true`.").length === 1);
    assert.ok(lintRenderedContent("cursor", "ph.md", "Leftover {{ASK_TOOL}} here.").length === 1);
  });

  it("--check-local and --parity continue working", () => {
    const checkLocal = runInstaller(["--check-local"]);
    assert.equal(checkLocal.status, 0, checkLocal.stderr);
    assert.match(checkLocal.stdout, /jstack\.local\.json OK/);

    const parity = runInstaller(["--parity"]);
    assert.equal(parity.status, 0, parity.stderr);
    assert.match(parity.stdout, /Wrote .*PARITY\.md/);
  });
});
