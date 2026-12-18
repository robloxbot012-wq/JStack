// Contract test for the Auto-Graphify hook bindings in hosts.json.
// Spawns every host's graphify binding exactly as hosts.json describes it (using python -S from
// jstack.local.json and PYTHONPATH pointing at JStack/graphify), feeds the shared stdin fixtures
// repointed at an isolated temp repo, and checks the host's output shape and delta handoff.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { hookEntriesFor, loadHosts } from "../scripts/lib/hosts.mjs";
import { loadLocalConfig, REPO_ROOT } from "../scripts/lib/local-config.mjs";

const FIXTURES = join(REPO_ROOT, "test", "fixtures", "hooks");
const GRAPHIFY_ROOT = join(REPO_ROOT, "graphify");
const FASTPATH = join(GRAPHIFY_ROOT, "graphify", "auto", "hook_fastpath.py");
const FIXTURE_REPO_WIN = "C:\\Users\\Jaydon\\.gemini\\antigravity\\scratch\\JStack";
const FIXTURE_REPO_POSIX = FIXTURE_REPO_WIN.replaceAll("\\", "/");

const localCfg = loadLocalConfig();
const PYTHON = localCfg.python;
const doc = loadHosts();

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeTempWorkspace(tag) {
  const root = mkdtempSync(join(os.tmpdir(), `jstack-graphify-${tag}-`));
  tempDirs.push(root);
  const repo = join(root, "app_repo");
  const autoHome = join(root, "auto_home");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "pyproject.toml"), "[project]\nname='app'\n", "utf8");

  const authLines = [
    "def authenticate_user(token):",
    "    return verify_token(token)",
    "",
    "def verify_token(token):",
    "    return bool(token)",
    "",
    ...Array.from({ length: 95 }, (_, i) => `# filler line ${i}`),
  ];
  const billingLines = [
    "def charge_card(amount):",
    "    return amount",
    "",
    ...Array.from({ length: 92 }, (_, i) => `# pad ${i}`),
  ];
  writeFileSync(join(repo, "auth.py"), `${authLines.join("\n")}\n`, "utf8");
  writeFileSync(join(repo, "billing.py"), `${billingLines.join("\n")}\n`, "utf8");

  const env = {
    ...process.env,
    GRAPHIFY_AUTO_HOME: autoHome,
    GRAPHIFY_AUTO_ALLOW_ROOTS: root,
    PYTHONPATH: GRAPHIFY_ROOT,
  };
  return { root, repo, autoHome, env };
}

function runPython(args, env, { stdin = "", cwd = REPO_ROOT } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON, args, { env, cwd, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

async function seedGraphBlocking(repo, env) {
  const res = await runPython(
    ["-m", "graphify.auto.worker", "--root", repo, "--reason", "contract_init", "--blocking"],
    env
  );
  assert.equal(res.code, 0, `worker init failed: exit=${res.code} stderr=${res.stderr}`);
  const statePath = join(repo, "graphify-out", "auto_state.json");
  assert.ok(existsSync(statePath), "worker did not publish auto_state.json");
}

async function waitForRevision(repo, minRev, timeoutMs = 15000) {
  const statePath = join(repo, "graphify-out", "auto_state.json");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const st = JSON.parse(readFileSync(statePath, "utf8"));
      if (Number(st.revision || 0) >= minRev) return st;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for graphify revision >= ${minRev} in ${repo}`);
}

function loadFixture(hostId, name, repo) {
  const raw = readFileSync(join(FIXTURES, hostId, `${name}.json`), "utf8");
  const obj = JSON.parse(raw);
  const rewrite = (v) => {
    if (typeof v === "string") {
      return v.replaceAll(FIXTURE_REPO_WIN, repo).replaceAll(FIXTURE_REPO_POSIX, repo.replaceAll("\\", "/"));
    }
    if (Array.isArray(v)) return v.map(rewrite);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, rewrite(val)]));
    }
    return v;
  };
  return rewrite(obj);
}

async function runBinding(entry, payload, env) {
  assert.equal(entry.runtime, "python");
  assert.deepEqual(entry.runtimeFlags, ["-S"]);
  const stdin = typeof payload === "string" ? payload : JSON.stringify(payload);
  const res = await runPython([...entry.runtimeFlags, join(REPO_ROOT, entry.script), ...entry.args], env, { stdin });
  assert.equal(res.code, 0, `${entry.id} exit=${res.code} stderr=${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

function setReadTarget(hostId, fixture, absPath, relPath) {
  const copy = structuredClone(fixture);
  if (hostId === "antigravity") {
    copy.toolCall.args.Path = absPath;
  } else if (hostId === "cursor") {
    copy.tool_input.target_file = absPath;
  } else if (hostId === "claude") {
    copy.tool_input.file_path = absPath;
  } else if (hostId === "codex") {
    copy.tool_input.command = `cat ${relPath}`;
  }
  return copy;
}

function makePostEditPayload(hostId, repo, absPath, relPath) {
  const editFixture = loadFixture(hostId, "pre_tool-edit", repo);
  if (hostId === "antigravity") {
    editFixture.toolCall.args.Path = absPath;
    editFixture.toolResult = "ok";
    return { toolName: editFixture.toolCall.name, payload: editFixture };
  }
  if (hostId === "cursor") {
    editFixture.hook_event_name = "postToolUse";
    editFixture.tool_input.file_path = absPath;
    editFixture.tool_output = "ok";
    return { toolName: editFixture.tool_name, payload: editFixture };
  }
  if (hostId === "claude") {
    editFixture.hook_event_name = "PostToolUse";
    editFixture.tool_input.file_path = absPath;
    editFixture.tool_response = { ok: true };
    return { toolName: editFixture.tool_name, payload: editFixture };
  }
  if (hostId === "codex") {
    editFixture.hook_event_name = "PostToolUse";
    editFixture.tool_input.command = `*** Begin Patch\n*** Update File: ${relPath}\n@@\n-x\n+y\n*** End Patch\n`;
    editFixture.tool_response = "ok";
    return { toolName: editFixture.tool_name, payload: editFixture };
  }
  throw new Error(`Unhandled host ${hostId}`);
}

const hookSpecificShapes = {
  sessionSeed: (out) => {
    assert.deepEqual(Object.keys(out), ["hookSpecificOutput"]);
    assert.deepEqual(Object.keys(out.hookSpecificOutput).sort(), ["additionalContext", "hookEventName"]);
    assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
    assert.ok(out.hookSpecificOutput.additionalContext.includes("Auto-Graphify Map"));
  },
  turnClean: (out) => assert.deepEqual(out, {}),
  turnDelta: (out, sym) => {
    assert.deepEqual(Object.keys(out), ["hookSpecificOutput"]);
    assert.deepEqual(Object.keys(out.hookSpecificOutput).sort(), ["additionalContext", "hookEventName"]);
    assert.equal(out.hookSpecificOutput.hookEventName, "UserPromptSubmit");
    assert.ok(out.hookSpecificOutput.additionalContext.includes(sym), `missing ${sym} in ${out.hookSpecificOutput.additionalContext}`);
  },
  preAllow: (out) => assert.deepEqual(out, {}),
  preDeny: (out, sym) => {
    assert.deepEqual(Object.keys(out), ["hookSpecificOutput"]);
    assert.deepEqual(Object.keys(out.hookSpecificOutput).sort(), [
      "hookEventName",
      "permissionDecision",
      "permissionDecisionReason",
    ]);
    assert.equal(out.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
    assert.ok(out.hookSpecificOutput.permissionDecisionReason.includes(sym));
  },
  postNoop: (out) => assert.deepEqual(out, {}),
};

const SHAPES = {
  antigravity: {
    sessionSeed: (out) => {
      assert.deepEqual(Object.keys(out), ["injectSteps"]);
      assert.ok(out.injectSteps[0].systemMessage.systemMessage.includes("Auto-Graphify Map"));
    },
    turnClean: (out) => assert.deepEqual(out, {}),
    turnDelta: (out, sym) => {
      assert.deepEqual(Object.keys(out), ["injectSteps"]);
      assert.ok(out.injectSteps[0].systemMessage.systemMessage.includes(sym));
    },
    preAllow: (out) => assert.deepEqual(out, { decision: "allow" }),
    preDeny: (out, sym) => {
      assert.deepEqual(Object.keys(out).sort(), ["decision", "reason"]);
      assert.equal(out.decision, "deny");
      assert.ok(out.reason.includes(sym));
    },
    postNoop: (out) => assert.deepEqual(out, {}),
  },
  cursor: {
    sessionSeed: (out) => {
      assert.deepEqual(Object.keys(out), ["additional_context"]);
      assert.ok(out.additional_context.includes("Auto-Graphify Map"));
    },
    turnClean: (out) => assert.deepEqual(out, { continue: true }),
    turnDelta: (out) => assert.deepEqual(out, { continue: true }),
    preAllow: (out) => assert.deepEqual(out, { permission: "allow" }),
    preDeny: (out, sym) => {
      assert.deepEqual(Object.keys(out).sort(), ["agent_message", "permission", "user_message"]);
      assert.equal(out.permission, "deny");
      assert.ok(out.agent_message.includes(sym));
      assert.ok(out.user_message.includes(sym));
    },
    postNoop: (out) => assert.deepEqual(out, {}),
  },
  claude: hookSpecificShapes,
  codex: hookSpecificShapes,
};

describe("graphify bindings x hosts (hosts.json)", () => {
  for (const host of doc.hosts) {
    describe(host.id, () => {
      const bindings = hookEntriesFor(doc, host.id).filter((e) => e.script.startsWith("graphify/"));
      const byId = Object.fromEntries(bindings.map((b) => [b.id, b]));
      const shape = SHAPES[host.id];

      it("has expected python -S bindings and output contract definition", () => {
        assert.ok(shape, `no expected output shapes for host ${host.id}`);
        assert.ok(bindings.length >= 4, `expected >= 4 graphify bindings for ${host.id}, got ${bindings.length}`);
        for (const b of bindings) {
          assert.equal(b.runtime, "python");
          assert.deepEqual(b.runtimeFlags, ["-S"]);
          assert.deepEqual(b.args, ["--host", host.id, "--event", host.events[b.event], "--auto-graphify-hook"]);
        }
      });

      it("spawns every graphify binding from hosts.json and validates output shapes end-to-end", async () => {
        const { repo, env } = makeTempWorkspace(host.id);
        await seedGraphBlocking(repo, env);
        const exercised = new Set();

        // 1. graphify-session-start
        const ssBinding = byId["graphify-session-start"];
        assert.ok(ssBinding);
        const ssOut = await runBinding(ssBinding, loadFixture(host.id, "session_start", repo), env);
        shape.sessionSeed(ssOut);
        exercised.add(ssBinding.id);

        // 2. graphify-turn-start (clean state -> no delta)
        const tsBinding = byId["graphify-turn-start"];
        assert.ok(tsBinding);
        const tsClean = await runBinding(tsBinding, loadFixture(host.id, "turn_start", repo), env);
        shape.turnClean(tsClean);
        exercised.add(tsBinding.id);

        // 3. graphify-pre-tool (read/grep on antigravity/cursor/claude; shell read/grep on codex)
        const preBinding = byId["graphify-pre-tool"] || byId["graphify-pre-tool-codex"];
        if (preBinding) {
          const readFixture = loadFixture(host.id, "pre_tool-read", repo);
          const readTool = host.id === "antigravity" ? readFixture.toolCall.name : readFixture.tool_name;
          assert.match(readTool, new RegExp(preBinding.matcher));
          const allowOut = await runBinding(preBinding, setReadTarget(host.id, readFixture, join(repo, "auth.py"), "auth.py"), env);
          shape.preAllow(allowOut);
          const denyOut = await runBinding(preBinding, setReadTarget(host.id, readFixture, join(repo, "billing.py"), "billing.py"), env);
          shape.preDeny(denyOut, "charge_card");
          exercised.add(preBinding.id);
        }

        // 4. graphify-post-observe
        const obsBinding = byId["graphify-post-observe"];
        assert.ok(obsBinding);
        const postFixture = loadFixture(host.id, "post_tool", repo);
        const postTool = host.id === "antigravity" ? postFixture.toolCall.name : postFixture.tool_name;
        assert.match(postTool, new RegExp(obsBinding.matcher));
        const obsOut = await runBinding(obsBinding, postFixture, env);
        shape.postNoop(obsOut);
        exercised.add(obsBinding.id);

        // 5. graphify-post-edit -> triggers rebuild to rev 2
        const editBinding = byId["graphify-post-edit"];
        assert.ok(editBinding);
        const authPath = join(repo, "auth.py");
        writeFileSync(
          authPath,
          `${readFileSync(authPath, "utf8")}\ndef revoke_session(uid):\n    return uid\n`,
          "utf8"
        );
        const { toolName: editTool, payload: editPayload } = makePostEditPayload(host.id, repo, authPath, "auth.py");
        assert.match(editTool, new RegExp(editBinding.matcher));
        const editOut = await runBinding(editBinding, editPayload, env);
        shape.postNoop(editOut);
        exercised.add(editBinding.id);
        await waitForRevision(repo, 2);

        // 6. graphify-turn-start after edit -> emits delta (or stashes for cursor turn_context)
        const tsDelta = await runBinding(tsBinding, loadFixture(host.id, "turn_start", repo), env);
        shape.turnDelta(tsDelta, "revoke_session");

        // 7. graphify-file-edit (Cursor afterFileEdit) + delta CLI claim verification
        const fileEditBinding = byId["graphify-file-edit"];
        if (fileEditBinding) {
          // First claim the pending delta stashed by step 6 via hook_fastpath.py delta (no PYTHONPATH, cwd=repo).
          const cleanEnv = Object.fromEntries(Object.entries(env).filter(([k]) => k.toUpperCase() !== "PYTHONPATH"));
          const firstClaim = await runPython(
            ["-S", FASTPATH, "delta", "--workspace", repo, "--host", "cursor"],
            cleanEnv,
            { cwd: repo }
          );
          assert.equal(firstClaim.code, 0, `fastpath delta stderr=${firstClaim.stderr}`);
          assert.ok(firstClaim.stdout.includes("revoke_session"), `expected revoke_session in: ${firstClaim.stdout}`);
          const secondClaim = await runPython(
            ["-S", FASTPATH, "delta", "--workspace", repo, "--host", "cursor"],
            cleanEnv,
            { cwd: repo }
          );
          assert.equal(secondClaim.code, 0);
          assert.equal(secondClaim.stdout, "");

          // Trigger afterFileEdit -> rev 3 -> beforeSubmitPrompt -> claim via python -S -m graphify auto delta.
          const billingPath = join(repo, "billing.py");
          writeFileSync(
            billingPath,
            `${readFileSync(billingPath, "utf8")}\ndef refund_card(amount):\n    return -amount\n`,
            "utf8"
          );
          const afePayload = {
            ...loadFixture("cursor", "turn_start", repo),
            hook_event_name: "afterFileEdit",
            file_path: billingPath,
          };
          const afeOut = await runBinding(fileEditBinding, afePayload, env);
          shape.postNoop(afeOut);
          exercised.add(fileEditBinding.id);
          await waitForRevision(repo, 3);

          const tsDelta2 = await runBinding(tsBinding, loadFixture("cursor", "turn_start", repo), env);
          shape.turnDelta(tsDelta2, "refund_card");

          const modFirst = await runPython(
            ["-S", "-m", "graphify", "auto", "delta", "--workspace", repo, "--host", "cursor"],
            env,
            { cwd: repo }
          );
          assert.equal(modFirst.code, 0, `module delta stderr=${modFirst.stderr}`);
          assert.ok(modFirst.stdout.includes("refund_card"), `expected refund_card in: ${modFirst.stdout}`);
          const modSecond = await runPython(
            ["-S", "-m", "graphify", "auto", "delta", "--workspace", repo, "--host", "cursor"],
            env,
            { cwd: repo }
          );
          assert.equal(modSecond.code, 0);
          assert.equal(modSecond.stdout, "");
        }

        // Confirm every graphify binding listed in hosts.json for this host was actually spawned.
        assert.deepEqual([...exercised].sort(), bindings.map((b) => b.id).sort());

        // 8. Fail-open on malformed stdin
        const badTurn = await runBinding(tsBinding, "{not valid json", env);
        shape.turnClean(badTurn);
      });
    });
  }

  it("codex PreToolUse Bash read fixture matches hookSpecificOutput contract directly", async () => {
    const { repo, env } = makeTempWorkspace("codex-pre");
    await seedGraphBlocking(repo, env);
    const readFixture = loadFixture("codex", "pre_tool-read", repo);
    const directEntry = {
      id: "codex-pre-tool-direct",
      runtime: "python",
      runtimeFlags: ["-S"],
      script: "graphify/graphify/auto/hook_fastpath.py",
      args: ["--host", "codex", "--event", "PreToolUse", "--auto-graphify-hook"],
    };
    const allowOut = await runBinding(directEntry, setReadTarget("codex", readFixture, join(repo, "auth.py"), "auth.py"), env);
    SHAPES.codex.preAllow(allowOut);
    const denyOut = await runBinding(directEntry, setReadTarget("codex", readFixture, join(repo, "billing.py"), "billing.py"), env);
    SHAPES.codex.preDeny(denyOut, "charge_card");
  });
});
