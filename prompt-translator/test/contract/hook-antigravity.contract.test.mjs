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

function runAntigravityViaCmd(payloadObj, extraEnv = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const scriptPath = resolve("src/cli/hook-antigravity.mjs");
    const cmdLine = `${process.execPath} "${scriptPath}"`;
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

describe("hook-antigravity subprocess contract (cmd.exe /c)", () => {
  it("passes follow-up invocationNum=1 immediately and translates omitted invocationNum (protojson 0 default)", async () => {
    const home = mkdtempSync(join(os.tmpdir(), "pt-ag-home-"));
    const clipFile = join(home, "clip.txt");
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, "config.json"), JSON.stringify({ reviewMode: "always" }), "utf8");

    const url = await startMockOllama({
      style: "concise",
      rewrittenPrompt: "Reduce overfitting (prevent the model from memorizing training data) in the trainer.",
      introducedTerms: [
        { term: "overfitting", explanation: "prevent the model from memorizing training data" },
      ],
      ambiguities: ["Confirm target epoch budget"],
    });

    const followOut = await runAntigravityViaCmd(
      { conversationId: "ag-1", invocationNum: 1, lastUserInput: "this has plenty of words to test follow up" },
      { PROMPT_TRANSLATOR_HOME: home }
    );
    assert.deepEqual(followOut, {});

    const pauseOut = await runAntigravityViaCmd(
      {
        conversationId: "ag-1",
        workspacePaths: [process.cwd()],
        lastUserInput: "can we make the model have more generalization in training inside train.py so validation loss stops diverging",
      },
      {
        PROMPT_TRANSLATOR_HOME: home,
        PROMPT_TRANSLATOR_OLLAMA_URL: url,
        PROMPT_TRANSLATOR_CLIPBOARD_CAPTURE: clipFile,
      }
    );

    assert.equal(pauseOut.terminationBehavior, "terminate");
    assert.ok(Array.isArray(pauseOut.injectSteps));
    assert.equal(pauseOut.injectSteps[0].systemMessage.systemMessage, "");
    assert.ok(pauseOut.injectSteps[0].systemMessage.metadata.user_markdown.includes("Confirm target epoch budget"));

    const copied = readFileSync(clipFile, "utf8");
    assert.ok(!copied.includes("Confirm target epoch budget"));
    assert.ok(copied.includes("Reduce overfitting"));

    const edited = `${copied} Also log validation accuracy after each epoch during the run.`;
    const passOut = await runAntigravityViaCmd(
      { conversationId: "ag-1", workspacePaths: [process.cwd()], lastUserInput: edited },
      { PROMPT_TRANSLATOR_HOME: home, PROMPT_TRANSLATOR_OLLAMA_URL: url }
    );
    assert.deepEqual(passOut, {});
  });

  it("executes original prompt directly with top banner on LoRA lockout by default, and pauses when reviewMode=always", async () => {
    const homeDirect = mkdtempSync(join(os.tmpdir(), "pt-ag-fb-direct-"));
    cleanups.push(() => rmSync(homeDirect, { recursive: true, force: true }));

    const directOut = await runAntigravityViaCmd(
      {
        conversationId: "ag-fb-direct",
        workspacePaths: [process.cwd()],
        lastUserInput: "can we make the model have more generalization in training inside train.py so validation loss stops diverging",
      },
      {
        PROMPT_TRANSLATOR_HOME: homeDirect,
        LOCAL_AIDE_FORCE_TRAINING: "1",
      }
    );
    assert.equal(directOut.terminationBehavior, undefined);
    assert.ok(directOut.injectSteps[0].systemMessage.systemMessage.includes("Single-Turn Direct Execution"));
    assert.ok(directOut.injectSteps[0].systemMessage.systemMessage.includes("Executing original prompt directly"));
    assert.ok(directOut.injectSteps[0].systemMessage.metadata.user_markdown.includes("Translation unavailable"));

    const logPath = join(homeDirect, "logs", "last-errors.jsonl");
    assert.ok(existsSync(logPath), "logs/last-errors.jsonl should be created in temp home");
    const logContent = readFileSync(logPath, "utf8");
    assert.ok(logContent.includes("locked_out_lora_training"), "log should contain lockout failure code");

    const home = mkdtempSync(join(os.tmpdir(), "pt-ag-fb-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, "config.json"), JSON.stringify({ reviewMode: "always" }), "utf8");

    const fbOut = await runAntigravityViaCmd(
      {
        conversationId: "ag-fb",
        workspacePaths: [process.cwd()],
        lastUserInput: "can we make the model have more generalization in training inside train.py so validation loss stops diverging",
      },
      {
        PROMPT_TRANSLATOR_HOME: home,
        LOCAL_AIDE_FORCE_TRAINING: "1",
      }
    );

    assert.equal(fbOut.terminationBehavior, undefined);
    assert.ok(fbOut.injectSteps[0].systemMessage.systemMessage.includes("Single-Turn Scope"));
    assert.ok(fbOut.injectSteps[0].systemMessage.metadata.user_markdown.includes("LoRA training"));

    const turn2Out = await runAntigravityViaCmd(
      {
        conversationId: "ag-fb",
        workspacePaths: [process.cwd()],
        lastUserInput: "yes use that rewritten technical prompt and also run the unit tests after editing",
      },
      {
        PROMPT_TRANSLATOR_HOME: home,
        LOCAL_AIDE_FORCE_TRAINING: "1",
      }
    );
    assert.deepEqual(turn2Out, {});
  });

  it("warns and renders full copyable block when clipboard write fails", async () => {
    const home = mkdtempSync(join(os.tmpdir(), "pt-ag-clipfail-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, "config.json"), JSON.stringify({ reviewMode: "always" }), "utf8");
    const url = await startMockOllama({
      style: "concise",
      rewrittenPrompt: "Enable weight decay (penalty keeping weights small) during optimization.",
      introducedTerms: [],
      ambiguities: [],
    });

    const out = await runAntigravityViaCmd(
      {
        conversationId: "ag-cf",
        workspacePaths: [process.cwd()],
        lastUserInput: "can we make the model have more generalization in training inside train.py so validation loss stops diverging",
      },
      {
        PROMPT_TRANSLATOR_HOME: home,
        PROMPT_TRANSLATOR_OLLAMA_URL: url,
        PROMPT_TRANSLATOR_CLIPBOARD_FAIL: "1",
      }
    );

    assert.equal(out.terminationBehavior, "terminate");
    const md = out.injectSteps[0].systemMessage.metadata.user_markdown;
    assert.ok(md.includes("Auto-copy to clipboard failed"));
    assert.ok(md.includes("Enable weight decay (penalty keeping weights small)"));
  });

  it("auto-applies short clear rewrites without terminating and passes through needsTranslation=false", async () => {
    const home = mkdtempSync(join(os.tmpdir(), "pt-ag-auto-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));

    const urlAuto = await startMockOllama({
      needsTranslation: true,
      needsUserReview: false,
      reviewReason: "Short clear rewrite",
      style: "concise",
      rewrittenPrompt: "Reduce overfitting (prevent memorizing training data) in train.py during training.",
      introducedTerms: [],
      ambiguities: ["Confirm epoch count"],
    });

    const autoOut = await runAntigravityViaCmd(
      {
        conversationId: "ag-auto-1",
        workspacePaths: [process.cwd()],
        lastUserInput: "can we make the model have more generalization in training inside train.py so validation loss stops diverging",
      },
      {
        PROMPT_TRANSLATOR_HOME: home,
        PROMPT_TRANSLATOR_OLLAMA_URL: urlAuto,
      }
    );
    assert.equal(autoOut.terminationBehavior, undefined);
    const sysMsg = autoOut.injectSteps[0].systemMessage.systemMessage;
    assert.ok(sysMsg.startsWith("[Clarified Prompt] "), `expected compact header, got: ${sysMsg}`);
    assert.ok(!sysMsg.includes("Auto-Applied Single-Turn Clarification"));
    assert.ok(!sysMsg.includes("Possible ambiguities"));
    assert.ok(!sysMsg.includes("Confirm epoch count"));
    assert.ok(sysMsg.trim().split(/\s+/).length <= 120);
    assert.equal(autoOut.injectSteps[0].systemMessage.metadata, undefined);

    const urlSkip = await startMockOllama({
      needsTranslation: false,
      needsUserReview: false,
      reviewReason: "Simple conversational question",
      style: "concise",
      rewrittenPrompt: "So is the scheduled backup workflow already set up to automatically run every morning without manual confirmation from me",
      introducedTerms: [],
      ambiguities: [],
    });

    const skipOut = await runAntigravityViaCmd(
      {
        conversationId: "ag-auto-2",
        workspacePaths: [process.cwd()],
        lastUserInput: "So is the scheduled backup workflow already set up to automatically run every morning without manual confirmation from me",
      },
      {
        PROMPT_TRANSLATOR_HOME: home,
        PROMPT_TRANSLATOR_OLLAMA_URL: urlSkip,
      }
    );
    assert.deepEqual(skipOut, {});
  });

  it("deduplicates background wakeup with same conversationId and lastUserInput", async () => {
    const home = mkdtempSync(join(os.tmpdir(), "pt-ag-dedup-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));

    let callCount = 0;
    const url = await new Promise((resolvePromise) => {
      const server = http.createServer((req, res) => {
        callCount++;
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          res.writeHead(200, { "Content-Type": "application/x-ndjson" });
          res.end(`${JSON.stringify({ message: { content: JSON.stringify({ needsTranslation: true, needsUserReview: false, style: "concise", rewrittenPrompt: "Reduce overfitting in train.py during training.", introducedTerms: [], ambiguities: ["Unused ambiguity note"] }) }, done: true })}\n`);
        });
      });
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        cleanups.push(() => new Promise((r) => server.close(() => r())));
        resolvePromise(`http://127.0.0.1:${addr.port}`);
      });
    });

    const payload = {
      conversationId: "ag-dedup-1",
      workspacePaths: [process.cwd()],
      lastUserInput: "can we make the model have more generalization in training inside train.py so validation loss stops diverging",
    };

    const firstOut = await runAntigravityViaCmd(payload, {
      PROMPT_TRANSLATOR_HOME: home,
      PROMPT_TRANSLATOR_OLLAMA_URL: url,
    });
    assert.ok(firstOut.injectSteps, "first call should return injectSteps");
    assert.ok(firstOut.injectSteps[0].systemMessage.systemMessage.startsWith("[Clarified Prompt] "));
    assert.ok(!firstOut.injectSteps[0].systemMessage.systemMessage.includes("Unused ambiguity note"));
    assert.equal(callCount, 1, "mock Ollama should be hit exactly once on first call");

    const secondOut = await runAntigravityViaCmd(payload, {
      PROMPT_TRANSLATOR_HOME: home,
      PROMPT_TRANSLATOR_OLLAMA_URL: url,
    });
    assert.deepEqual(secondOut, {}, "second call with same input should return {}");
    assert.equal(callCount, 1, "mock Ollama should NOT be hit a second time");
  });

  it("passes through bypass slash commands and short conversational prompts with zero Ollama calls", async () => {
    const home = mkdtempSync(join(os.tmpdir(), "pt-ag-short-"));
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

    const skipInputs = [
      "I thought a graphify was going to solve this issue",
      "nvm it was correct",
      "yes go ahead",
      "ok do it",
      "/compact keep errors and summary of all fifteen edited files in src/core/orchestrator.mjs",
      "/summarize all changes we made to src/core/orchestrator.mjs across the session",
      "/clear reset conversation memory",
      "/nocompact continue with the remaining fixes in src/core/orchestrator.mjs",
      "/raw refactor src/core/orchestrator.mjs without any prompt translation",
      "/bro check why the local build failed in src/core/orchestrator.mjs",
      "/local-aide read src/core/orchestrator.mjs directly without local redirection",
    ];

    for (let i = 0; i < skipInputs.length; i += 1) {
      const out = await runAntigravityViaCmd(
        {
          conversationId: `ag-skip-${i}`,
          workspacePaths: [process.cwd()],
          lastUserInput: skipInputs[i],
        },
        {
          PROMPT_TRANSLATOR_HOME: home,
          PROMPT_TRANSLATOR_OLLAMA_URL: url,
        }
      );
      assert.deepEqual(out, {}, `expected {} pass_through for: ${skipInputs[i]}`);
    }
    assert.equal(callCount, 0, "Ollama should never be called for bypass slash commands or short conversational prompts");
  });
});
