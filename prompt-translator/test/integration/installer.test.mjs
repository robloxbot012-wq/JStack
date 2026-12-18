import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { updateUserConfig } from "../../src/adapters/config.mjs";
import {
  inspectInstallStatus,
  installHooks,
  uninstallHooks,
} from "../../src/adapters/installer.mjs";

const tempDirs = [];
function makeTmp(prefix) {
  const dir = mkdtempSync(join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop(), { recursive: true, force: true }); } catch {}
  }
});

describe("installer", () => {
  it("merges Cursor hooks.json idempotently preserving guard-read-hook.mjs first and Antigravity migrated-settings", () => {
    const userHome = makeTmp("pt-inst-user-");
    const ptHome = makeTmp("pt-inst-home-");

    const cursorDir = join(userHome, ".cursor");
    const migratedDir = join(userHome, ".gemini", "config", "plugins", "migrated-settings");
    mkdirSync(cursorDir, { recursive: true });
    mkdirSync(migratedDir, { recursive: true });

    const initialCursorHooks = {
      version: 1,
      hooks: {
        beforeSubmitPrompt: [
          {
            command: "\"C:\\node.exe\" \"C:\\local-aide\\scripts\\guard-read-hook.mjs\" --platform cursor --mode optout",
            timeout: 3,
          },
        ],
        preToolUse: [{ command: "keep-me", matcher: "^Read$", timeout: 5 }],
      },
    };
    const migratedContent = JSON.stringify({ "local-aide-read-guard": { PreToolUse: [] } }, null, 2);
    writeFileSync(join(cursorDir, "hooks.json"), JSON.stringify(initialCursorHooks, null, 2), "utf8");
    writeFileSync(join(migratedDir, "hooks.json"), migratedContent, "utf8");

    const r1 = installHooks({ userHome, ptHome });
    assert.equal(r1.antigravity.changed, true);
    assert.equal(r1.cursor.changed, true);

    const hooksAfter1 = readFileSync(join(cursorDir, "hooks.json"), "utf8");
    const parsed1 = JSON.parse(hooksAfter1);
    assert.equal(parsed1.hooks.beforeSubmitPrompt.length, 2);
    assert.ok(parsed1.hooks.beforeSubmitPrompt[0].command.includes("guard-read-hook.mjs"));
    assert.ok(parsed1.hooks.beforeSubmitPrompt[1].command.includes("--prompt-translator-hook"));
    assert.deepEqual(parsed1.hooks.preToolUse, initialCursorHooks.hooks.preToolUse);

    // Second and third installs are byte-identical no-ops.
    const r2 = installHooks({ userHome, ptHome });
    const r3 = installHooks({ userHome, ptHome });
    assert.equal(r2.antigravity.changed, false);
    assert.equal(r2.cursor.changed, false);
    assert.equal(r3.cursor.changed, false);
    assert.equal(readFileSync(join(cursorDir, "hooks.json"), "utf8"), hooksAfter1);
    assert.equal(readFileSync(join(migratedDir, "hooks.json"), "utf8"), migratedContent);

    // Enable/disable updates config.json only without touching hooks.json.
    updateUserConfig({ enabled: false }, { homeDir: ptHome });
    const statusDisabled = inspectInstallStatus({ userHome, ptHome });
    assert.equal(statusDisabled.enabled, false);
    assert.equal(statusDisabled.cursor.guardReadHookFirst, true);
    assert.equal(statusDisabled.cursor.mcpInstalled, true);
    assert.equal(statusDisabled.cursor.ruleInstalled, true);
    assert.equal(readFileSync(join(cursorDir, "hooks.json"), "utf8"), hooksAfter1);

    // Uninstall removes only prompt-translator entries and preserves guard-read-hook.mjs.
    const un = uninstallHooks({ userHome, ptHome });
    assert.equal(un.antigravityRemoved, true);
    assert.equal(un.cursorRemoved, true);
    assert.equal(existsSync(join(userHome, ".gemini", "config", "plugins", "prompt-translator")), false);
    assert.equal(readFileSync(join(migratedDir, "hooks.json"), "utf8"), migratedContent);

    const afterUninstall = JSON.parse(readFileSync(join(cursorDir, "hooks.json"), "utf8"));
    assert.equal(afterUninstall.hooks.beforeSubmitPrompt.length, 1);
    assert.ok(afterUninstall.hooks.beforeSubmitPrompt[0].command.includes("guard-read-hook.mjs"));
    assert.equal(existsSync(join(cursorDir, "rules", "prompt-translator.mdc")), false);
  });

  it("sets timeout === 35 on both Antigravity and Cursor hooks.json entries", () => {
    const userHome = makeTmp("pt-inst-timeout-user-");
    const ptHome = makeTmp("pt-inst-timeout-home-");
    mkdirSync(join(userHome, ".cursor"), { recursive: true });

    installHooks({ userHome, ptHome });

    // Check Antigravity hooks.json timeout.
    const agHooksPath = join(userHome, ".gemini", "config", "plugins", "prompt-translator", "hooks.json");
    assert.ok(existsSync(agHooksPath), "Antigravity hooks.json should exist after install");
    const agHooks = JSON.parse(readFileSync(agHooksPath, "utf8"));
    const agEntry = agHooks?.["prompt-translator"]?.PreInvocation?.[0];
    assert.ok(agEntry, "Antigravity PreInvocation entry should exist");
    assert.equal(agEntry.timeout, 35, "Antigravity hook timeout should be 35");

    // Check Cursor hooks.json timeout.
    const cursorHooksPath = join(userHome, ".cursor", "hooks.json");
    assert.ok(existsSync(cursorHooksPath), "Cursor hooks.json should exist after install");
    const cursorHooks = JSON.parse(readFileSync(cursorHooksPath, "utf8"));
    const cursorEntries = cursorHooks?.hooks?.beforeSubmitPrompt || [];
    const ptEntry = cursorEntries.find((e) =>
      typeof e.command === "string" && e.command.includes("--prompt-translator-hook")
    );
    assert.ok(ptEntry, "Cursor prompt-translator hook entry should exist");
    assert.equal(ptEntry.timeout, 35, "Cursor hook timeout should be 35");
  });

  it("refuses to overwrite malformed Cursor hooks.json and generates .cmd shims when nodeExe has spaces", () => {
    const userHome = makeTmp("pt-inst-bad-");
    const ptHome = makeTmp("pt-inst-badhome-");
    mkdirSync(join(userHome, ".cursor"), { recursive: true });
    writeFileSync(join(userHome, ".cursor", "hooks.json"), "{ invalid json", "utf8");

    assert.throws(
      () => installHooks({ userHome, ptHome, cursor: true, antigravity: false }),
      /malformed/i
    );
    assert.equal(readFileSync(join(userHome, ".cursor", "hooks.json"), "utf8"), "{ invalid json");

    const spaceHome = makeTmp("pt-inst-space-");
    const spacePt = makeTmp("pt-inst-spacept-");
    const res = installHooks({
      userHome: spaceHome,
      ptHome: spacePt,
      nodeExe: "C:\\Program Files\\nodejs\\node.exe",
    });
    assert.ok(res.antigravity.command.endsWith(".cmd"));
    assert.ok(res.cursor.command.endsWith(".cmd"));
    assert.equal(
      existsSync(join(spaceHome, ".gemini", "config", "plugins", "prompt-translator", "run-antigravity-hook.cmd")),
      true
    );
    assert.equal(existsSync(join(spacePt, "bin", "run-cursor-hook.cmd")), true);
  });
});
