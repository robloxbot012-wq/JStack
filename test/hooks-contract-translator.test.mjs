// Contract test for the prompt-translator hook bindings in hosts.json.
// Spawns every host's turn_start translator binding exactly as hosts.json describes it, feeds
// the shared stdin fixtures (prompt swapped per scenario), and checks the host's output shape.
// The engine is a local mock Ollama, so results are deterministic and never touch real qwen4.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { hookEntriesFor, loadHosts } from "../scripts/lib/hosts.mjs";
import { REPO_ROOT } from "../scripts/lib/local-config.mjs";

const FIXTURES = join(REPO_ROOT, "test", "fixtures", "hooks");
const PROMPT_FIELD = { antigravity: "lastUserInput", cursor: "prompt", claude: "prompt", codex: "prompt" };
const PROMPT = "make the read guard in local-aide also cover the view_file tool and add a regression test so we notice if it ever breaks again";
const REWRITE = "Extend the local-aide read guard to cover the view_file tool and add a regression test for it.";

const clarified = (text) => {
  assert.equal(typeof text, "string");
  assert.ok(text.startsWith("[Clarified Prompt] "), `expected [Clarified Prompt] header, got: ${text}`);
  assert.ok(text.includes(REWRITE));
  assert.ok(text.trim().split(/\s+/).length <= 120);
};
const userPromptSubmit = {
  auto: (out) => {
    assert.deepEqual(Object.keys(out), ["hookSpecificOutput"]);
    assert.deepEqual(Object.keys(out.hookSpecificOutput).sort(), ["additionalContext", "hookEventName"]);
    assert.equal(out.hookSpecificOutput.hookEventName, "UserPromptSubmit");
    clarified(out.hookSpecificOutput.additionalContext);
  },
  pause: (out) => {
    assert.deepEqual(Object.keys(out).sort(), ["decision", "reason"]);
    assert.equal(out.decision, "block");
    assert.ok(out.reason.includes(REWRITE));
  },
  pass: (out) => assert.deepEqual(out, {}),
};

// Expected stdout shape per host and scenario. A host added to hosts.json without a row here fails.
const SHAPES = {
  antigravity: {
    auto: (out) => {
      assert.deepEqual(Object.keys(out), ["injectSteps"]);
      clarified(out.injectSteps[0].systemMessage.systemMessage);
    },
    pause: (out) => {
      assert.equal(out.terminationBehavior, "terminate");
      assert.ok(out.injectSteps[0].systemMessage.metadata.user_markdown.includes(REWRITE));
    },
    pass: (out) => assert.deepEqual(out, {}),
  },
  cursor: {
    // Cursor cannot inject context: the hook lets the prompt through and turn_context serves it.
    auto: async (out, ctx) => {
      assert.deepEqual(out, { continue: true });
      clarified(await callTurnContext(ctx.home, { conversationId: "fixture-cursor-0001" }));
    },
    pause: (out) => {
      assert.deepEqual(Object.keys(out).sort(), ["continue", "user_message"]);
      assert.equal(out.continue, false);
      assert.ok(out.user_message.includes(REWRITE));
    },
    pass: (out) => assert.deepEqual(out, { continue: true }),
  },
  claude: userPromptSubmit,
  codex: userPromptSubmit,
};

const SCENARIOS = {
  auto: { config: {}, prompt: PROMPT },
  pause: { config: { reviewMode: "always" }, prompt: PROMPT },
  pass: { config: {}, prompt: `/raw ${PROMPT}` },
};

let mockUrl;
let mockServer;
const homes = [];

before(async () => {
  mockServer = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const content = JSON.stringify({
        needsTranslation: true,
        needsUserReview: false,
        reviewReason: "clear single task",
        style: "concise",
        rewrittenPrompt: REWRITE,
        introducedTerms: [],
        ambiguities: [],
      });
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.end(`${JSON.stringify({ message: { content }, done: true })}\n`);
    });
  });
  await new Promise((r) => mockServer.listen(0, "127.0.0.1", r));
  mockUrl = `http://127.0.0.1:${mockServer.address().port}`;
});

after(async () => {
  await new Promise((r) => mockServer.close(r));
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

function makeHome(config) {
  const home = mkdtempSync(join(os.tmpdir(), "jstack-pt-contract-"));
  homes.push(home);
  writeFileSync(join(home, "config.json"), JSON.stringify(config), "utf8");
  return home;
}

function childEnv(home) {
  return {
    ...process.env,
    PROMPT_TRANSLATOR_HOME: home,
    PROMPT_TRANSLATOR_OLLAMA_URL: mockUrl,
    PROMPT_TRANSLATOR_CLIPBOARD_CAPTURE: join(home, "clipboard.txt"),
    PROMPT_TRANSLATOR_DISABLE_TELEMETRY: "1",
    LOCAL_AIDE_IGNORE_QUIET: "1",
    LOCAL_AIDE_IGNORE_TRAINING: "1",
  };
}

function runProcess(args, env, stdin) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

async function runBinding(entry, stdinObj, home) {
  assert.equal(entry.runtime, "node");
  const res = await runProcess([...entry.runtimeFlags, join(REPO_ROOT, entry.script), ...entry.args], childEnv(home), JSON.stringify(stdinObj));
  assert.equal(res.code, 0, `exit=${res.code} stderr=${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

async function callTurnContext(home, args, toolName = "turn_context") {
  const requests = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: toolName, arguments: args } },
  ];
  const res = await runProcess(
    [join(REPO_ROOT, "prompt-translator", "src", "cli", "mcp-cursor.mjs")],
    childEnv(home),
    requests.map((r) => `${JSON.stringify(r)}\n`).join("")
  );
  const reply = res.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l)).find((m) => m.id === 2);
  assert.ok(reply?.result, `no tools/call result: ${res.stdout} ${res.stderr}`);
  return reply.result.content[0].text;
}

const doc = loadHosts();

describe("prompt-translator bindings x hosts (hosts.json)", () => {
  for (const host of doc.hosts) {
    describe(host.id, () => {
      const bindings = hookEntriesFor(doc, host.id).filter((e) => e.script.startsWith("prompt-translator/"));

      it("has exactly one turn_start translator binding on the host's native event", () => {
        assert.equal(bindings.length, 1, JSON.stringify(bindings));
        assert.equal(bindings[0].event, "turn_start");
        assert.equal(bindings[0].nativeEvent, host.events.turn_start);
        assert.ok(SHAPES[host.id], `no expected output shapes for host ${host.id}`);
      });

      for (const [name, scenario] of Object.entries(SCENARIOS)) {
        it(`${name}: stdout matches the ${host.id} contract`, async () => {
          const fixture = JSON.parse(readFileSync(join(FIXTURES, host.id, "turn_start.json"), "utf8"));
          fixture[PROMPT_FIELD[host.id]] = scenario.prompt;
          const home = makeHome(scenario.config);
          const out = await runBinding(bindings[0], fixture, home);
          await SHAPES[host.id][name](out, { home });
        });
      }
    });
  }
});

describe("turn_context (Cursor MCP)", () => {
  it("returns NONE when no translation is waiting and no delta command is configured", async () => {
    assert.equal(await callTurnContext(makeHome({}), {}), "NONE");
  });

  it("returns the configured delta command's output under [Auto-Graphify Delta]", async () => {
    const home = makeHome({ graphifyDeltaCommand: [process.execPath, "-e", "process.stdout.write('fixture-delta: 1 node changed')"] });
    assert.equal(await callTurnContext(home, {}), "[Auto-Graphify Delta]\nfixture-delta: 1 node changed");
  });

  it("reports a failing delta command instead of inventing content", async () => {
    const home = makeHome({ graphifyDeltaCommand: [process.execPath, "-e", "process.exit(3)"] });
    assert.equal(await callTurnContext(home, {}), "[Auto-Graphify Delta] unavailable: exit 3");
  });

  it("returns the clarified prompt and the delta together in one call, and the alias matches", async () => {
    const home = makeHome({ graphifyDeltaCommand: [process.execPath, "-e", "process.stdout.write('[Auto-Graphify Delta] fixture-delta')"] });
    const cursor = doc.hosts.find((h) => h.id === "cursor");
    const fixture = JSON.parse(readFileSync(join(FIXTURES, "cursor", "turn_start.json"), "utf8"));
    fixture.prompt = PROMPT;
    const binding = hookEntriesFor(doc, cursor.id).find((e) => e.script.startsWith("prompt-translator/"));
    assert.deepEqual(await runBinding(binding, fixture, home), { continue: true });

    const text = await callTurnContext(home, { conversationId: "fixture-cursor-0001" });
    const [prompt, delta] = text.split("\n\n");
    clarified(prompt);
    assert.equal(delta, "[Auto-Graphify Delta] fixture-delta");
    assert.equal(await callTurnContext(home, { conversationId: "fixture-cursor-0001" }, "get_translated_prompt"), "[Auto-Graphify Delta] fixture-delta");
  });
});
