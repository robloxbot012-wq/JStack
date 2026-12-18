// Contract test for every local-aide hook binding in hosts.json across all 4 hosts, plus hooks/jexec.mjs.
// Spawns each binding exactly as hosts.json spells it (runtime + runtimeFlags + script + args), feeds the
// shared stdin fixtures, and validates the host's output dialect. Uses a temp LOCAL_AIDE_STATE_DIR and a
// local stub Ollama so live state and real qwen4 are never touched.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { hookEntriesFor, loadHosts } from "../scripts/lib/hosts.mjs";
import { REPO_ROOT } from "../scripts/lib/local-config.mjs";

const FIXTURES = join(REPO_ROOT, "test", "fixtures", "hooks");
const JEXEC = join(REPO_ROOT, "hooks", "jexec.mjs");
const doc = loadHosts();

let stubServer;
let stubUrl;
const tempDirs = [];

function mkTempDir(prefix) {
  const dir = mkdtempSync(join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

before(async () => {
  stubServer = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url?.startsWith("/api/tags")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "qwen4-35b-a3b:iq4xs" }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((r) => stubServer.listen(0, "127.0.0.1", r));
  stubUrl = `http://127.0.0.1:${stubServer.address().port}`;
});

after(async () => {
  await new Promise((r) => stubServer.close(r));
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function runProc(exe, args, env, stdin = null) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (stdin !== null) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

function hookEnv(stateDir, extra = {}) {
  return {
    ...process.env,
    LOCAL_AIDE_TEST: "1",
    LOCAL_AIDE_STATE_DIR: stateDir,
    LOCAL_AIDE_IGNORE_QUIET: "1",
    LOCAL_AIDE_IGNORE_TRAINING: "1",
    LOCAL_AIDE_IGNORE_CIRCUIT: "1",
    LOCAL_AIDE_FORCE_REMOTE: "1",
    LOCAL_AIDE_URL: stubUrl,
    LOCAL_AIDE_TOKEN: "contract-test-token",
    LOCAL_AIDE_POST_COMPRESS_NO_LLM: "1",
    ...extra,
  };
}

function loadFixture(hostId, name) {
  return JSON.parse(readFileSync(join(FIXTURES, hostId, `${name}.json`), "utf8"));
}

async function runBinding(entry, payload, stateDir, extraEnv = {}) {
  assert.equal(entry.runtime, "node");
  const args = [...entry.runtimeFlags, join(REPO_ROOT, entry.script), ...entry.args];
  const res = await runProc(process.execPath, args, hookEnv(stateDir, extraEnv), JSON.stringify(payload));
  assert.equal(res.code, 0, `${entry.id} failed exit=${res.code} stderr=${res.stderr}`);
  const trimmed = res.stdout.trim();
  return { raw: trimmed, json: trimmed ? JSON.parse(trimmed) : null };
}

function assertAllow(hostId, event, out) {
  if (event === "post_tool") {
    assert.equal(out.raw, "", `${hostId} post_tool allow must be silent`);
    return;
  }
  assert.ok(out.json, `${hostId} ${event} allow must emit JSON`);
  if (hostId === "antigravity") {
    assert.deepEqual(out.json, event === "turn_start" ? { continue: true } : { decision: "allow" });
  } else if (hostId === "cursor") {
    assert.deepEqual(out.json, event === "turn_start" ? { continue: true } : { permission: "allow" });
  } else {
    assert.deepEqual(out.json, {});
  }
}

function assertDeny(hostId, out, matchRx) {
  assert.ok(out.json, `${hostId} deny must emit JSON`);
  if (hostId === "antigravity") {
    assert.equal(out.json.decision, "deny");
    assert.match(out.json.reason, matchRx);
  } else if (hostId === "cursor") {
    assert.equal(out.json.permission, "deny");
    assert.match(out.json.agent_message, matchRx);
    assert.equal(out.json.user_message, out.json.agent_message);
  } else {
    assert.equal(out.json.hookSpecificOutput?.hookEventName, "PreToolUse");
    assert.equal(out.json.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(out.json.hookSpecificOutput?.permissionDecisionReason, matchRx);
  }
}

function extractRewrite(hostId, out) {
  assert.ok(out.json, `${hostId} rewrite_input must emit JSON`);
  if (hostId === "antigravity") {
    assert.equal(out.json.decision, "allow");
    assert.ok(out.json.overwrite && typeof out.json.overwrite === "object");
    return out.json.overwrite;
  }
  if (hostId === "cursor") {
    assert.equal(out.json.permission, "allow");
    assert.ok(out.json.updated_input && typeof out.json.updated_input === "object");
    return out.json.updated_input;
  }
  if (hostId === "claude") {
    assert.equal(out.json.hookSpecificOutput?.hookEventName, "PreToolUse");
    assert.equal(out.json.hookSpecificOutput?.permissionDecision, "allow");
    assert.ok(out.json.hookSpecificOutput?.updatedInput && typeof out.json.hookSpecificOutput.updatedInput === "object");
    return out.json.hookSpecificOutput.updatedInput;
  }
  assert.fail(`host ${hostId} does not support rewrite_input`);
}

function setShellCmd(hostId, payload, cmd) {
  const clone = structuredClone(payload);
  if (hostId === "antigravity") clone.toolCall.args.CommandLine = cmd;
  else clone.tool_input.command = cmd;
  return clone;
}

function setReadFile(hostId, payload, filePath) {
  const clone = structuredClone(payload);
  if (hostId === "antigravity") clone.toolCall.args = { Path: filePath };
  else if (hostId === "cursor") clone.tool_input = { target_file: filePath };
  else clone.tool_input = { file_path: filePath };
  return clone;
}

function makeLargeWritePayload(hostId, filePath, content) {
  const base = loadFixture(hostId, "pre_tool-edit");
  if (hostId === "antigravity") {
    base.toolCall = { id: "w1", name: "write_file", args: { Path: filePath, Content: content } };
  } else {
    base.tool_name = "Write";
    base.tool_input = { file_path: filePath, content };
  }
  return base;
}

function makeSwarmPayload(hostId, { model = "Claude Opus 5.5 (High)", brief = "Investigate architecture race condition" } = {}) {
  const base = loadFixture(hostId, "pre_tool-shell");
  if (hostId === "antigravity") {
    base.modelName = model;
    base.toolCall = { id: "s1", name: "swarm", args: { action: "add", name: "arch-1", brief } };
  } else {
    base.model = model;
    base.tool_name = "Task";
    base.tool_input = { prompt: brief, subagent_type: "generalPurpose" };
  }
  return base;
}

function makeLocalAgentStartPostPayload(hostId) {
  const base = loadFixture(hostId, "post_tool");
  if (hostId === "antigravity") {
    base.toolCall = { id: "a1", name: "mcp_jstack_local-aide_local_agent", args: { action: "start", tasks: [{ prompt: "hi" }] } };
  } else if (hostId === "cursor") {
    base.tool_name = "local_agent";
    base.tool_input = { action: "start", tasks: [{ prompt: "hi" }] };
  } else {
    base.tool_name = "mcp__local-aide__local_agent";
    base.tool_input = { action: "start", tasks: [{ prompt: "hi" }] };
  }
  return base;
}

describe("local-aide hook bindings x hosts (hosts.json)", () => {
  const bigDir = mkTempDir("jstack-la-files-");
  const file500 = join(bigDir, "large-source.js");
  writeFileSync(file500, Array.from({ length: 500 }, (_, i) => `export const v${i + 1} = ${i + 1};`).join("\n") + "\n", "utf8");
  const fileHuge = join(bigDir, "massive-source.js");
  writeFileSync(fileHuge, "// " + "x".repeat(540 * 1024) + "\n", "utf8");
  const bigWriteBody = Array.from({ length: 180 }, (_, i) => `const line${i + 1} = ${i + 1};`).join("\n") + "\n";

  for (const host of doc.hosts) {
    const bindings = hookEntriesFor(doc, host.id).filter((e) => e.script.startsWith("local-aide/"));
    const byId = new Map(bindings.map((b) => [b.id, b]));

    describe(host.id, () => {
      it("lists expected local-aide bindings with valid host events", () => {
        assert.ok(bindings.length >= 4, `expected >= 4 local-aide bindings for ${host.id}`);
        for (const b of bindings) {
          assert.equal(b.nativeEvent, host.events[b.event]);
        }
      });

      if (byId.has("local-aide-read-guard")) {
        it("local-aide-read-guard (v5): fixture allow, >150L full deny, anti-chunked-read evasion, >512KB deny", async () => {
          const stateDir = mkTempDir(`jstack-read-${host.id}-`);
          const b = byId.get("local-aide-read-guard");
          const fx = loadFixture(host.id, "pre_tool-read");

          assertAllow(host.id, "pre_tool", await runBinding(b, fx, stateDir));

          // >150L full read -> deny to local_analyze
          const deniedLarge = await runBinding(b, setReadFile(host.id, fx, file500), stateDir);
          assertDeny(host.id, deniedLarge, /local_analyze/i);

          // Anti-chunked-read evasion: 1st narrow read of >150L file passes, 2nd narrow read of same file without local LLM denies
          const narrow1 = setReadFile(host.id, fx, file500);
          if (host.id === "antigravity") {
            narrow1.toolCall.args.StartLine = 1;
            narrow1.toolCall.args.EndLine = 80;
          } else {
            narrow1.tool_input.offset = 1;
            narrow1.tool_input.limit = 80;
          }
          assertAllow(host.id, "pre_tool", await runBinding(b, narrow1, stateDir));
          const narrow2 = structuredClone(narrow1);
          if (host.id === "antigravity") {
            narrow2.toolCall.args.StartLine = 81;
            narrow2.toolCall.args.EndLine = 160;
          } else {
            narrow2.tool_input.offset = 81;
            narrow2.tool_input.limit = 80;
          }
          assertDeny(host.id, await runBinding(b, narrow2, stateDir), /chunked read evasion|local_analyze/i);

          const deniedHuge = await runBinding(b, setReadFile(host.id, fx, fileHuge), stateDir);
          assertDeny(host.id, deniedHuge, /local_analyze/i);
        });
      }

      if (byId.has("local-aide-write-guard")) {
        it("local-aide-write-guard (v5): tiny edit allow, >40L edit deny, >2-hunk edit deny, >60L new source write deny", async () => {
          const stateDir = mkTempDir(`jstack-write-${host.id}-`);
          const b = byId.get("local-aide-write-guard");
          assertAllow(host.id, "pre_tool", await runBinding(b, loadFixture(host.id, "pre_tool-edit"), stateDir));

          // >60L new source write -> deny
          const write75 = Array.from({ length: 75 }, (_, i) => `const line${i + 1} = ${i + 1};`).join("\n") + "\n";
          const denied = await runBinding(b, makeLargeWritePayload(host.id, join(bigDir, "new-mod.js"), write75), stateDir);
          assertDeny(host.id, denied, /local_execute/i);

          // >40L source edit -> deny
          const edit50 = Array.from({ length: 50 }, (_, i) => `const e${i + 1} = ${i + 1};`).join("\n") + "\n";
          const bigEdit = loadFixture(host.id, "pre_tool-edit");
          if (host.id === "antigravity") {
            bigEdit.toolCall = { id: "e1", name: "edit_file", args: { Path: join(bigDir, "mod.js"), Target: "x", Replacement: edit50 } };
          } else {
            bigEdit.tool_name = "Edit";
            bigEdit.tool_input = { file_path: join(bigDir, "mod.js"), old_string: "x", new_string: edit50 };
          }
          assertDeny(host.id, await runBinding(b, bigEdit, stateDir), /local_execute/i);

          // >2-hunk source edit -> deny
          const multiEdit = loadFixture(host.id, "pre_tool-edit");
          if (host.id === "antigravity") {
            multiEdit.toolCall = {
              id: "e2",
              name: "edit_file",
              args: {
                Path: join(bigDir, "mod.js"),
                Edits: [
                  { Target: "a", Replacement: "b" },
                  { Target: "c", Replacement: "d" },
                  { Target: "e", Replacement: "f" },
                ],
              },
            };
          } else {
            multiEdit.tool_name = "MultiEdit";
            multiEdit.tool_input = {
              file_path: join(bigDir, "mod.js"),
              edits: [
                { old_string: "a", new_string: "b" },
                { old_string: "c", new_string: "d" },
                { old_string: "e", new_string: "f" },
              ],
            };
          }
          assertDeny(host.id, await runBinding(b, multiEdit, stateDir), /local_execute/i);
        });
      }

      if (byId.has("local-aide-command-guard")) {
        it("local-aide-command-guard: deny rules, jexec wrapping, trivial/recursion exemptions, codex fallback", async () => {
          const stateDir = mkTempDir(`jstack-cmd-${host.id}-`);
          const b = byId.get("local-aide-command-guard");
          const fx = loadFixture(host.id, "pre_tool-shell");

          // Fixture command ("git status --short")
          const fxOut = await runBinding(b, fx, stateDir);
          if (host.id === "cursor" || host.id === "claude") {
            const patch = extractRewrite(host.id, fxOut);
            assert.match(patch.command, /jexec\.mjs/);
            assert.match(patch.command, new RegExp(`--host ${host.id} --b64 `));
            if (host.id === "cursor" && process.platform === "win32") {
              assert.ok(patch.command.startsWith("& "), "Cursor Windows jexec wrap must start with & ");
            }
            if (host.id === "claude") {
              assert.ok(!patch.command.startsWith("& "), "Claude Bash jexec wrap must not start with & ");
            }
            // Recursion guard: feeding the wrapped command back must be allowed without double wrapping
            assertAllow(host.id, "pre_tool", await runBinding(b, setShellCmd(host.id, fx, patch.command), stateDir));
          } else {
            assertAllow(host.id, "pre_tool", fxOut);
          }

          // Trivial command stays unwrapped
          assertAllow(host.id, "pre_tool", await runBinding(b, setShellCmd(host.id, fx, "echo hello"), stateDir));

          // Build/test/diff deny on all 4 hosts (including chained commands and node --test)
          assertDeny(host.id, await runBinding(b, setShellCmd(host.id, fx, "npm test"), stateDir), /run_triage/i);
          assertDeny(host.id, await runBinding(b, setShellCmd(host.id, fx, "Push-Location repo; node --test test/foo.test.mjs"), stateDir), /run_triage/i);
          assertDeny(host.id, await runBinding(b, setShellCmd(host.id, fx, "cd repo && git diff HEAD~1"), stateDir), /local_analyze/i);

          // Uncapped file dump: rewrite_input on antigravity/cursor/claude, deny-redirect fallback on codex
          const dumpOut = await runBinding(b, setShellCmd(host.id, fx, "cat huge.log"), stateDir);
          if (host.id === "codex") {
            assertDeny(host.id, dumpOut, /run_triage|read_smart|-Tail 60/i);
          } else {
            const patch = extractRewrite(host.id, dumpOut);
            const rewritten = patch.CommandLine || patch.command;
            assert.match(rewritten, /Select-Object -Last 60|tail -n 60/);
          }
        });
      }

      if (byId.has("local-aide-swarm-guard")) {
        it("local-aide-swarm-guard: Stage 1 deny before local_agent, Stage 2 model tier-down after tracker", async () => {
          const stateDir = mkTempDir(`jstack-swarm-${host.id}-`);
          const b = byId.get("local-aide-swarm-guard");
          const tracker = byId.get("local-aide-session-tracker");

          assertDeny(host.id, await runBinding(b, makeSwarmPayload(host.id), stateDir), /local_agent\(action="start"/i);

          // Record local_agent(action="start") via the host's session tracker binding
          assertAllow(host.id, "post_tool", await runBinding(tracker, makeLocalAgentStartPostPayload(host.id), stateDir));

          // Now Stage 1 passes and Step 2 rewrites model one tier lower
          const stage2 = await runBinding(b, makeSwarmPayload(host.id), stateDir);
          const patch = extractRewrite(host.id, stage2);
          assert.equal(patch.model, "Gemini 4 Carbon (High)");

          // Antigravity invoke_subagent: Stage 1 denies on fresh conv, allows after local_agent start without corrupting Model enum
          if (host.id === "antigravity") {
            const freshState = mkTempDir("jstack-invoke-ag-");
            const invPayload = loadFixture("antigravity", "pre_tool-shell");
            invPayload.modelName = "Claude Opus 5.5 (High)";
            invPayload.toolCall = {
              id: "inv1",
              name: "invoke_subagent",
              args: { TypeName: "poteto-agent", Role: "Feature Builder", Prompt: "Investigate architecture race condition", Model: "inherit" },
            };
            assertDeny("antigravity", await runBinding(b, invPayload, freshState), /local_agent\(action="start"/i);
            assertAllow("antigravity", "post_tool", await runBinding(tracker, makeLocalAgentStartPostPayload("antigravity"), freshState));
            const invAllowed = await runBinding(b, invPayload, freshState);
            assertAllow("antigravity", "pre_tool", invAllowed);
            assert.equal(invAllowed.overwrite, undefined);
          }
        });
      }

      if (byId.has("local-aide-swarm-guard-subagent-start")) {
        it("local-aide-swarm-guard-subagent-start: cursor subagentStart deny shape", async () => {
          const stateDir = mkTempDir("jstack-substart-cursor-");
          const b = byId.get("local-aide-swarm-guard-subagent-start");
          const payload = {
            conversation_id: "fixture-cursor-sub-1",
            hook_event_name: "subagentStart",
            cursor_version: "fixture",
            model: "Claude Opus 5.5 (High)",
            subagent_type: "generalPurpose",
          };
          assertDeny("cursor", await runBinding(b, payload, stateDir), /local_agent\(action="start"/i);
        });
      }

      if (byId.has("local-aide-optout")) {
        it("local-aide-optout: turn_start allow + /local-aide unlocks subsequent guards", async () => {
          const stateDir = mkTempDir(`jstack-optout-${host.id}-`);
          const opt = byId.get("local-aide-optout");
          const cmd = byId.get("local-aide-command-guard");
          const turnFx = loadFixture(host.id, "turn_start");

          assertAllow(host.id, "turn_start", await runBinding(opt, turnFx, stateDir));

          const optTurn = structuredClone(turnFx);
          optTurn.prompt = "/local-aide run npm test directly";
          assertAllow(host.id, "turn_start", await runBinding(opt, optTurn, stateDir));

          // Same session's subsequent `npm test` now bypasses command guard
          const shellFx = setShellCmd(host.id, loadFixture(host.id, "pre_tool-shell"), "npm test");
          assertAllow(host.id, "pre_tool", await runBinding(cmd, shellFx, stateDir));
        });
      }

      if (byId.has("local-aide-session-tracker")) {
        it("local-aide-session-tracker: silent post_tool + records .call/.llm/.agents for local_agent start", async () => {
          const stateDir = mkTempDir(`jstack-track-${host.id}-`);
          const b = byId.get("local-aide-session-tracker");

          assertAllow(host.id, "post_tool", await runBinding(b, loadFixture(host.id, "post_tool"), stateDir));

          const mcpPayload = makeLocalAgentStartPostPayload(host.id);
          assertAllow(host.id, "post_tool", await runBinding(b, mcpPayload, stateDir));

          const sessionsDir = join(stateDir, "sessions");
          const files = readdirSync(sessionsDir);
          assert.ok(files.some((f) => f.endsWith(".call")), "expected .call file");
          assert.ok(files.some((f) => f.endsWith(".llm")), "expected .llm file");
          assert.ok(files.some((f) => f.endsWith(".agents")), "expected .agents file");
        });
      }

      if (byId.has("local-aide-post-compress")) {
        it("local-aide-post-compress: small fixture silent, >2KB emits host rewrite_output + archives verbatim", async () => {
          const stateDir = mkTempDir(`jstack-postcomp-${host.id}-`);
          const b = byId.get("local-aide-post-compress");
          const fx = loadFixture(host.id, "post_tool");

          // Fixture has 40 short lines (~1KB <= 2KB) -> silent no-op
          assertAllow(host.id, "post_tool", await runBinding(b, fx, stateDir));

          // Large (>4KB) built-in shell output -> compressed + archived
          const bigText = Array.from({ length: 120 }, (_, i) => `output line ${i + 1}: ${"a".repeat(40)}`).join("\n");
          const bigFx = structuredClone(fx);
          if (host.id === "antigravity") bigFx.toolResult = bigText;
          else bigFx.tool_response = { stdout: bigText, stderr: "", interrupted: false, isImage: false };

          const out = await runBinding(b, bigFx, stateDir);
          assert.ok(out.json, `${host.id} post-compress must emit JSON for >2KB output`);
          let compressedText = "";
          if (host.id === "antigravity") {
            assert.equal(typeof out.json.overwriteResult, "string");
            compressedText = out.json.overwriteResult;
          } else if (host.id === "claude") {
            assert.equal(out.json.hookSpecificOutput?.hookEventName, "PostToolUse");
            assert.equal(typeof out.json.hookSpecificOutput?.updatedToolOutput, "string");
            compressedText = out.json.hookSpecificOutput.updatedToolOutput;
          }
          assert.match(compressedText, /\[Compressed by local-aide:/);
          const cacheFiles = readdirSync(join(stateDir, "tool-cache")).filter((f) => f.endsWith(".log"));
          assert.ok(cacheFiles.length >= 1, "archive file must exist in temp tool-cache");
          assert.equal(readFileSync(join(stateDir, "tool-cache", cacheFiles[0]), "utf8"), bigText);

          // Claude MCP tool output must use updatedMCPToolOutput
          if (host.id === "claude") {
            const mcpBig = structuredClone(bigFx);
            mcpBig.tool_name = "mcp__local-aide__local_analyze";
            mcpBig.tool_response = [{ type: "text", text: bigText }];
            const mcpOut = await runBinding(b, mcpBig, stateDir);
            assert.equal(mcpOut.json?.hookSpecificOutput?.hookEventName, "PostToolUse");
            assert.match(mcpOut.json?.hookSpecificOutput?.updatedMCPToolOutput || "", /\[Compressed by local-aide:/);
          }
        });
      }
    });
  }
});

describe("hooks/jexec.mjs", () => {
  it("distills a 5,000-line command to <= cap and archives verbatim output under LOCAL_AIDE_STATE_DIR/tool-cache", async () => {
    const stateDir = mkTempDir("jstack-jexec-5000-");
    const cap = 2048;
    const nodeFwd = process.execPath.replace(/\\/g, "/");
    const cmd = `& "${nodeFwd}" -e "for (let i = 1; i <= 5000; i++) console.log('line-' + i + ' verbose test payload');"`;
    const b64 = Buffer.from(cmd, "utf8").toString("base64");

    const res = await runProc(
      process.execPath,
      [JEXEC, "--host", "cursor", "--cap", String(cap), "--no-llm", "--b64", b64],
      hookEnv(stateDir)
    );
    assert.equal(res.code, 0, `jexec failed: ${res.stderr}`);
    const outBytes = Buffer.byteLength(res.stdout.trimEnd(), "utf8");
    assert.ok(outBytes <= cap, `expected output <= ${cap}B, got ${outBytes}B`);
    assert.match(res.stdout, /\[Compressed by local-aide:/);

    const m = res.stdout.match(/full verbatim output archived at ([^\]]+)\]/);
    assert.ok(m, `missing archive path in output:\n${res.stdout}`);
    const archivePath = m[1].trim();
    assert.ok(archivePath.startsWith(join(stateDir, "tool-cache")), `archive path must live under stateDir/tool-cache: ${archivePath}`);
    assert.ok(existsSync(archivePath), `archive file does not exist: ${archivePath}`);
    const archived = readFileSync(archivePath, "utf8");
    const archivedLines = archived.trimEnd().split(/\r?\n/);
    assert.equal(archivedLines.length, 5000);
    assert.equal(archivedLines[0], "line-1 verbose test payload");
    assert.equal(archivedLines[4999], "line-5000 verbose test payload");
  });

  it("passes short output through raw and preserves non-zero exit codes", async () => {
    const stateDir = mkTempDir("jstack-jexec-raw-");
    const nodeFwd = process.execPath.replace(/\\/g, "/");
    const okCmd = `& "${nodeFwd}" -e "console.log('short-ok')"`;
    const okRes = await runProc(
      process.execPath,
      [JEXEC, "--host", "cursor", "--no-llm", "--b64", Buffer.from(okCmd, "utf8").toString("base64")],
      hookEnv(stateDir)
    );
    assert.equal(okRes.code, 0);
    assert.equal(okRes.stdout.trim(), "short-ok");
    assert.ok(!okRes.stdout.includes("[Compressed by local-aide:"));

    const failCmd = `& "${nodeFwd}" -e "console.log('exit-seven'); process.exit(7)"`;
    const failRes = await runProc(
      process.execPath,
      [JEXEC, "--host", "cursor", "--no-llm", "--b64", Buffer.from(failCmd, "utf8").toString("base64")],
      hookEnv(stateDir)
    );
    assert.equal(failRes.code, 7, `expected exit code 7, got ${failRes.code}`);
    assert.equal(failRes.stdout.trim(), "exit-seven");
  });

  it("executes the exact Cursor guard-command-hook rewritten command end-to-end in PowerShell", async () => {
    const stateDir = mkTempDir("jstack-e2e-cursor-jexec-");
    const cmdBinding = hookEntriesFor(doc, "cursor").find((e) => e.id === "local-aide-command-guard");
    const nodeFwd = process.execPath.replace(/\\/g, "/");
    const rawCmd = `& "${nodeFwd}" -e "for (let i = 1; i <= 5000; i++) console.log('e2e-' + i + ' payload');"`;
    const fx = setShellCmd("cursor", loadFixture("cursor", "pre_tool-shell"), rawCmd);
    const out = await runBinding(cmdBinding, fx, stateDir);
    const patch = extractRewrite("cursor", out);

    const psRes = await runProc(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", patch.command],
      hookEnv(stateDir)
    );
    assert.equal(psRes.code, 0, `rewritten cursor command failed: ${psRes.stderr}`);
    assert.ok(Buffer.byteLength(psRes.stdout.trimEnd(), "utf8") <= 2048);
    assert.match(psRes.stdout, /\[Compressed by local-aide:/);
  });
});
