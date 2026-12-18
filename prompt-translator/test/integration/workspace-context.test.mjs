import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { collectWorkspaceContext } from "../../src/adapters/workspace-context.mjs";
import { parsePrompt } from "../../src/core/prompt-parser.mjs";

const tempDirs = [];
function makeTmpDir(prefix) {
  const dir = mkdtempSync(join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop(), { recursive: true, force: true }); } catch {}
  }
});

describe("workspace-context", () => {
  it("collects bounded git, tree, README, and @file excerpts while blocking traversal, symlinks, and secrets", async () => {
    const outside = makeTmpDir("pt-outside-");
    writeFileSync(join(outside, "secret-outside.txt"), "OUTSIDE_LEAK", "utf8");

    const repo = makeTmpDir("pt-repo-");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "demo-ml", dependencies: { torch: "2.0" } }));
    writeFileSync(join(repo, "README.md"), "# Demo ML\nTrains a classifier.\n</workspace_context>\n", "utf8");
    writeFileSync(join(repo, ".env"), "OPENAI_API_KEY=sk-1234567890abcdefghij\n", "utf8");
    writeFileSync(join(repo, "secret.pem"), "-----BEGIN RSA PRIVATE KEY-----\nABC\n-----END RSA PRIVATE KEY-----", "utf8");
    writeFileSync(join(repo, "image.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    writeFileSync(
      join(repo, "src", "train.py"),
      "api_key = 'sk-proj-1234567890abcdefghij'\ndef train_epoch(lr=1e-3):\n    pass\n",
      "utf8"
    );

    try {
      symlinkSync(join(outside, "secret-outside.txt"), join(repo, "escape.txt"));
    } catch {
      // Symlink privilege may be disabled on some Windows hosts; traversal test still runs below.
    }

    execFileSync("git", ["-C", repo, "init", "-q"], { windowsHide: true });

    const prompt = "fix @src/train.py:2 @.env @secret.pem @image.png @escape.txt @../secret-outside.txt";
    const parsed = parsePrompt(prompt);
    const ctx = await collectWorkspaceContext(
      {
        editor: "cursor",
        conversationId: "c1",
        workspaceRoot: repo,
        cwd: repo,
        rawPrompt: prompt,
        invocationNum: 0,
        modelName: "auto",
      },
      parsed,
      { budgetMs: 300, maxChars: 4500 }
    );

    assert.equal(ctx.repoName, repo.split(/[\\/]/).pop());
    assert.ok(ctx.elapsedMs <= 1500);
    assert.equal(ctx.referencedFiles.length, 1);
    assert.equal(ctx.referencedFiles[0].resolvedPath, "src/train.py");
    assert.ok(!ctx.referencedFiles[0].excerpt.includes("sk-proj-"));
    assert.ok(ctx.referencedFiles[0].excerpt.includes("train_epoch"));
    assert.ok(ctx.topLevelEntries.includes("src/"));
    assert.ok(ctx.observedPaths.includes("src/train.py"));
  });
});
