import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parsePrompt } from "../../src/core/prompt-parser.mjs";

describe("prompt-parser", () => {
  it("counts natural English and CJK words via Intl.Segmenter", () => {
    const en = parsePrompt("can we make the model have more generalization in training");
    assert.equal(en.naturalWordCount, 10);

    const cjk = parsePrompt("能不能让模型在训练时泛化能力更强一点");
    assert.equal(cjk.naturalWordCount, 12);

    const okCjk = parsePrompt("好的");
    assert.equal(okCjk.naturalWordCount, 1);
    assert.equal(okCjk.isShortConfirmation, true);
  });

  it("excludes fenced code blocks, URLs, @file mentions, paths, and slash commands from word count", () => {
    const prompt = [
      "/arena /plan inspect @src/core/gate.mjs and @\"dir with space/a.ts\"",
      "check https://example.com/docs/guide?x=1 and C:\\Users\\Jaydon\\app.ts and /etc/hosts",
      "```js",
      "const oneTwoThreeFourFiveSixSevenEightNine = 42;",
      "```",
    ].join("\n");

    const parsed = parsePrompt(prompt);
    assert.deepEqual(parsed.leadingSlashCommands, ["/arena", "/plan"]);
    assert.deepEqual(parsed.inlineSlashCommands, []);
    assert.deepEqual(parsed.atFileMentions, ["@src/core/gate.mjs", '@"dir with space/a.ts"']);
    assert.ok(parsed.filePaths.includes("C:\\Users\\Jaydon\\app.ts"));
    assert.ok(parsed.filePaths.includes("/etc/hosts"));
    assert.deepEqual(parsed.urls, ["https://example.com/docs/guide?x=1"]);
    assert.equal(parsed.fencedCodeBlocks.length, 1);
    assert.ok(parsed.promptWithCodePlaceholders.includes("[[CODE_BLOCK_1]]"));
    // Remaining natural words: "inspect", "and", "check", "and", "and" -> 5
    assert.equal(parsed.naturalWordCount, 5);
  });

  it("spares prose slash-pairs, version strings, emails, and route paths from misclassification", () => {
    const p1 = parsePrompt("pick yes/no for UI/UX and read/write in v1/v2.0");
    assert.deepEqual(p1.filePaths, []);
    assert.equal(p1.naturalWordCount, 12);

    const p2 = parsePrompt("email user@example.com about /api/chat");
    assert.deepEqual(p2.atFileMentions, []);
    assert.deepEqual(p2.inlineSlashCommands, []);
  });

  it("strips trailing backticks from inline paths", () => {
    const p = parsePrompt("check `C:\\foo\\bar.ts` please");
    assert.deepEqual(p.filePaths, ["C:\\foo\\bar.ts"]);
    assert.equal(p.naturalWordCount, 2);
  });

  it("detects pure slash commands and closed-vocabulary confirmations accurately", () => {
    assert.equal(parsePrompt("/compact").isPureSlashCommandOnly, true);
    assert.equal(parsePrompt("/arena /plan").isPureSlashCommandOnly, true);
    assert.equal(parsePrompt("/plan @src/app.mjs").isPureSlashCommandOnly, false);

    assert.equal(parsePrompt("yes, go ahead and continue").isShortConfirmation, true);
    assert.equal(parsePrompt("ok sounds good, option 2 please").isShortConfirmation, true);
    assert.equal(parsePrompt("A1").isShortConfirmation, true);

    assert.equal(
      parsePrompt("yes, also make the model generalize better during training").isShortConfirmation,
      false
    );
  });

  it("extracts Cursor fallback wrapper sentinel and markerId", () => {
    const parsed = parsePrompt("[Prompt Translator Fallback | Local qwen4 unavailable] [pt-fb:1a2b3c4d]\nRaw request:\nhi");
    assert.equal(parsed.cursorFallbackWrapper.detected, true);
    assert.equal(parsed.cursorFallbackWrapper.markerId, "1a2b3c4d");
  });
});
