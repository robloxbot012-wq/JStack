import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { loadRuntimeConfig } from "../../src/adapters/config.mjs";
import { inspectInstallStatus } from "../../src/adapters/installer.mjs";
import { checkLockout } from "../../src/adapters/lockout.mjs";

const status = inspectInstallStatus();
assert.equal(status.antigravity.installed, true, "Antigravity plugin must be installed");
assert.equal(status.cursor.installed, true, "Cursor hook must be installed");
assert.equal(status.cursor.guardReadHookFirst, true, "guard-read-hook.mjs must stay first");

const doctorRes = spawnSync(process.execPath, ["src/cli/main.mjs", "doctor", "--json"], {
  encoding: "utf8",
  windowsHide: true,
});
assert.equal(doctorRes.status, 0, `doctor failed: ${doctorRes.stderr}\n${doctorRes.stdout}`);
const doctorJson = JSON.parse(doctorRes.stdout);
assert.equal(doctorJson.ok, true, "doctor ok must be true");

const translateRes = spawnSync(
  process.execPath,
  [
    "src/cli/main.mjs",
    "translate",
    "can we make the model have more generalization in training",
    "--cwd",
    "C:\\Users\\Jaydon\\local-aide",
    "--json",
  ],
  {
    encoding: "utf8",
    windowsHide: true,
  }
);
assert.equal(translateRes.status, 0, `translate smoke failed: ${translateRes.stderr}`);
const translateJson = JSON.parse(translateRes.stdout);
assert.equal(translateJson.gateAction, "translate");

const cfg = loadRuntimeConfig();
const lockout = await checkLockout(cfg);
if (lockout.locked) {
  assert.equal(translateJson.action.kind, "fallback_active_model");
  console.log(`Track A (lockout active: ${lockout.reason}) verified cleanly.`);
} else if (
  translateJson.action.kind === "pause_with_preview" ||
  translateJson.action.kind === "auto_apply_translation"
) {
  assert.ok(translateJson.action.translation.rewrittenPrompt.length > 0);
  console.log(`Track B (live qwen4 ${translateJson.action.model}, kind=${translateJson.action.kind}) verified cleanly.`);
} else {
  assert.equal(translateJson.action.kind, "fallback_active_model");
  console.log(`Track A fallback verified (${translateJson.action.unavailableReason}).`);
}

console.log("LIVE_SMOKE_PASSED");
