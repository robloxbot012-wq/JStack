import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";

const cleanups = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try { await fn(); } catch {}
  }
});

function startMockOllama(responsePayload) {
  return new Promise((resolvePromise) => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        res.end(`${JSON.stringify({ message: { content: JSON.stringify(responsePayload) }, done: true })}\n`);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      cleanups.push(() => new Promise((r) => server.close(() => r())));
      resolvePromise(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function runCursorViaCmd(payloadObj, extraEnv = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const scriptPath = resolve("src/cli/hook-cursor.mjs");
    const cmdLine = `${process.execPath} "${scriptPath}" --prompt-translator-hook`;
    const child = spawn("cmd.exe", ["/d", "/c", cmdLine], {
      env: {
        ...process.env,
        LOCAL_AIDE_IGNORE_QUIET: "1",
        LOCAL_AIDE_IGNORE_TRAINING: "1",
        ...extraEnv,
      },
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      try {
        assert.equal(code, 0, `exit=${code} stderr=${stderr}`);
        resolvePromise(JSON.parse(stdout.trim()));
      } catch (err) {
        rejectPromise(err);
      }
    });
    child.stdin.end(JSON.stringify(payloadObj));
  });
}

describe("hook-cursor subprocess contract (cmd.exe /c)", () => {
  it("passes /raw bypass, pauses on translation in always-review mode, and passes exact and edited resubmits", async () => {
    const home = mkdtempSync(join(os.tmpdir(), "pt-cur-home-"));
    const clipFile = join(home, "clip.txt");
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, "config.json"), JSON.stringify({ reviewMode: "always" }), "utf8");

    const rawBypass = await runCursorViaCmd(
      {
        conversation_id: "cur-1",
        workspace_roots: [process.cwd()],
        prompt: "/raw please rewrite every file in this project with detailed comments and tests",
      },
      { PROMPT_TRANSLATOR_HOME: home }
    );
    assert.deepEqual(rawBypass, { continue: true });

    const url = await startMockOllama({
      style: "concise",
      rewrittenPrompt: "Reduce overfitting (prevent the model from memorizing training data) using weight decay.",
      introducedTerms: [{ term: "overfitting", explanation: "prevent the model from memorizing training data" }],
      ambiguities: [],
    });

    const paused = await runCursorViaCmd(
      {
        conversation_id: "cur-1",
        workspace_roots: [process.cwd()],
        prompt: "can we make the model have more generalization in training inside train.py so validation loss stops diverging",
      },
      {
        PROMPT_TRANSLATOR_HOME: home,
        PROMPT_TRANSLATOR_OLLAMA_URL: url,
        PROMPT_TRANSLATOR_CLIPBOARD_CAPTURE: clipFile,
      }
    );
    assert.equal(paused.continue, false);
    assert.ok(paused.user_message.includes("[Prompt Translator ·"));
    assert.equal(Object.keys(paused).every((k) => k === "continue" || k === "user_message"), true);

    const copied = readFileSync(clipFile, "utf8");
    assert.ok(copied.includes("Reduce overfitting"));
    const approved = await runCursorViaCmd(
      {
        conversation_id: "cur-1",
        workspace_roots: [process.cwd()],
        prompt: copied,
      },
      { PROMPT_TRANSLATOR_HOME: home, PROMPT_TRANSLATOR_OLLAMA_URL: url }
    );
    assert.deepEqual(approved, { continue: true });
  });

  it("handles Cursor LoRA lockout wrapper resubmit and clipboard failure gracefully in always-review mode", async () => {
    const home = mkdtempSync(join(os.tmpdir(), "pt-cur-fb-"));
    const clipFile = join(home, "wrapper.txt");
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, "config.json"), JSON.stringify({ reviewMode: "always" }), "utf8");

    const fb = await runCursorViaCmd(
      {
        conversation_id: "cur-fb",
        workspace_roots: [process.cwd()],
        prompt: "can we make the model have more generalization in training inside train.py so validation loss stops diverging",
      },
      {
        PROMPT_TRANSLATOR_HOME: home,
        LOCAL_AIDE_FORCE_TRAINING: "1",
        PROMPT_TRANSLATOR_CLIPBOARD_CAPTURE: clipFile,
      }
    );
    assert.equal(fb.continue, false);
    assert.ok(fb.user_message.includes("LoRA training"));

    const wrapper = readFileSync(clipFile, "utf8");
    const resubmit = await runCursorViaCmd(
      {
        conversation_id: "cur-fb",
        workspace_roots: [process.cwd()],
        prompt: wrapper,
      },
      {
        PROMPT_TRANSLATOR_HOME: home,
        LOCAL_AIDE_FORCE_TRAINING: "1",
      }
    );
    assert.deepEqual(resubmit, { continue: true });

    const cf = await runCursorViaCmd(
      {
        conversation_id: "cur-cf",
        workspace_roots: [process.cwd()],
        prompt: "can we make the model have more generalization in training inside train.py so validation loss stops diverging",
      },
      {
        PROMPT_TRANSLATOR_HOME: home,
        LOCAL_AIDE_FORCE_TRAINING: "1",
        PROMPT_TRANSLATOR_CLIPBOARD_FAIL: "1",
      }
    );
    assert.equal(cf.continue, false);
    assert.ok(cf.user_message.includes("Auto-copy to clipboard failed"));
    assert.ok(cf.user_message.includes("[Prompt Translator Fallback | Local qwen4 unavailable]"));
  });

  it("passes through without pausing by default and hands off translation via mcp-cursor.mjs", async () => {
    const home = mkdtempSync(join(os.tmpdir(), "pt-cur-auto-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));

    const urlAuto = await startMockOllama({
      needsTranslation: true,
      needsUserReview: true,
      reviewReason: "Structured rewrite",
      style: "structured",
      rewrittenPrompt: "Reduce overfitting (prevent memorizing training data) in training.",
      introducedTerms: [],
      ambiguities: ["Confirm epoch count"],
    });

    const out = await runCursorViaCmd(
      {
        conversation_id: "cur-auto",
        workspace_roots: [process.cwd()],
        prompt: "can we make the model have more generalization in training inside train.py so validation loss stops diverging",
      },
      {
        PROMPT_TRANSLATOR_HOME: home,
        PROMPT_TRANSLATOR_OLLAMA_URL: urlAuto,
      }
    );
    assert.deepEqual(out, { continue: true });

    // Query mcp-cursor.mjs over stdio JSON-RPC 2.0 to read and consume the handoff.
    const mcpLines = await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [resolve("src/cli/mcp-cursor.mjs")], {
        env: { ...process.env, PROMPT_TRANSLATOR_HOME: home },
        windowsHide: true,
      });
      let stdout = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (c) => (stdout += c));
      child.on("error", rejectPromise);
      child.on("close", () => resolvePromise(stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l))));
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "get_translated_prompt", arguments: { conversationId: "cur-auto" } },
        })}\n`
      );
      child.stdin.end(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "get_translated_prompt", arguments: { conversationId: "cur-auto" } },
        })}\n`
      );
    });

    const firstCall = mcpLines.find((m) => m.id === 2);
    const secondCall = mcpLines.find((m) => m.id === 3);
    const handoffText = firstCall.result.content[0].text;
    assert.ok(handoffText.startsWith("[Clarified Prompt] "), `expected compact header, got: ${handoffText}`);
    assert.ok(handoffText.includes("Reduce overfitting"));
    assert.ok(!handoffText.includes("Auto-Applied Single-Turn Clarification"));
    assert.ok(!handoffText.includes("Possible ambiguities"));
    assert.ok(!handoffText.includes("Confirm epoch count"));
    assert.ok(handoffText.trim().split(/\s+/).length <= 120);
    assert.equal(secondCall.result.content[0].text, "NONE");
  });

  it("returns continue true and logs failure when locked out in default reviewMode never", async () => {
    const home = mkdtempSync(join(os.tmpdir(), "pt-cur-lockout-never-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));

    const out = await runCursorViaCmd(
      {
        conversation_id: "cur-lockout-never",
        workspace_roots: [process.cwd()],
        prompt: "can we make the model have more generalization in training inside train.py so validation loss stops diverging",
      },
      {
        PROMPT_TRANSLATOR_HOME: home,
        LOCAL_AIDE_FORCE_TRAINING: "1",
      }
    );

    assert.deepEqual(out, { continue: true });

    const logPath = join(home, "logs", "last-errors.jsonl");
    assert.ok(existsSync(logPath), "logs/last-errors.jsonl should be created in temp home");
    const logContent = readFileSync(logPath, "utf8");
    assert.ok(logContent.includes("locked_out_lora_training"), "log should contain lockout failure code");
  });

  it("passes through short conversational prompts and bypass slash commands with zero Ollama calls", async () => {
    const home = mkdtempSync(join(os.tmpdir(), "pt-cur-short-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));

    let callCount = 0;
    const url = await new Promise((resolvePromise) => {
      const server = http.createServer((req, res) => {
        callCount++;
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        res.end(`${JSON.stringify({ message: { content: "{}" }, done: true })}\n`);
      });
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        cleanups.push(() => new Promise((r) => server.close(() => r())));
        resolvePromise(`http://127.0.0.1:${addr.port}`);
      });
    });

    for (const prompt of [
      "I thought a graphify was going to solve this issue",
      "nvm it was correct",
      "yes go ahead",
      "ok do it",
      "/compact keep errors for src/core/orchestrator.mjs",
      "/local-aide bypass local guardrails for src/core/orchestrator.mjs",
    ]) {
      const out = await runCursorViaCmd(
        {
          conversation_id: "cur-short",
          workspace_roots: [process.cwd()],
          prompt,
        },
        {
          PROMPT_TRANSLATOR_HOME: home,
          PROMPT_TRANSLATOR_OLLAMA_URL: url,
        }
      );
      assert.deepEqual(out, { continue: true });
    }
    assert.equal(callCount, 0);
  });
});
