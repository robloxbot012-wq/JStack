#!/usr/bin/env node
/**
 * Verification script for post-compress-hook.mjs
 * Tests:
 *   1. Small output -> {}
 *   2. Skill/doc path -> {}
 *   3. >2KB output via transcriptPath -> archives verbatim file + emits valid overwriteResult shorter than original
 *   4. LRU pruning
 *   5. Error fail-open -> {}
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, unlinkSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");
const TEST_STATE_DIR = mkdtempSync(join(tmpdir(), "post-compress-test-"));
const STATE_DIR = TEST_STATE_DIR;
const TOOL_CACHE_DIR = join(TEST_STATE_DIR, "tool-cache");
const HOOK_PATH = join(__dirname, "post-compress-hook.mjs");

let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (condition) {
    passed++;
    console.log(`  ✓ ${message}`);
  } else {
    failed++;
    console.error(`  ✗ ${message}`);
  }
}

function runHook(payload, env = {}) {
  const input = JSON.stringify(payload);
  const result = spawnSync(process.execPath, [HOOK_PATH], {
    input,
    encoding: "utf8",
    env: {
      ...process.env,
      LOCAL_AIDE_TEST: "1",
      LOCAL_AIDE_STATE_DIR: TEST_STATE_DIR,
      LOCAL_AIDE_TOOL_CACHE_DIR: TOOL_CACHE_DIR,
      ...env,
    },
    timeout: 15000,
  });
  return {
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    status: result.status,
  };
}

function cleanupToolCache() {
  try {
    if (existsSync(TOOL_CACHE_DIR)) {
      for (const f of readdirSync(TOOL_CACHE_DIR)) {
        try { unlinkSync(join(TOOL_CACHE_DIR, f)); } catch {}
      }
    }
  } catch {}
}

// Test 1: Small output -> {}
function testSmallOutput() {
  console.log("\nTest 1: Small output -> {}");
  cleanupToolCache();

  const payload = {
    toolCall: { id: "test-1", name: "read_file", args: { path: "src/main.ts" } },
    stepIdx: 0,
    toolResult: "console.log('hello');\nconst x = 1;\n",
  };

  const { stdout } = runHook(payload, {
    LOCAL_AIDE_POST_COMPRESS_NO_LLM: "1",
  });

  // Should emit nothing (empty {})
  assert(stdout.trim() === "", "Small output emits nothing (fail open)");
}

// Test 2: Skill/doc path -> {}
function testSkillDocPath() {
  console.log("\nTest 2: Skill/doc path -> {}");
  cleanupToolCache();

  const largeContent = "x".repeat(3000);
  const payload = {
    toolCall: { id: "test-2", name: "read_file", args: { path: ".gemini/skills/SKILL.md" } },
    stepIdx: 0,
    toolResult: largeContent,
  };

  const { stdout } = runHook(payload, {
    LOCAL_AIDE_POST_COMPRESS_NO_LLM: "1",
  });

  assert(stdout.trim() === "", "Skill/doc path emits nothing");
}

// Test 3: >2KB output via transcriptPath -> archives + emits overwriteResult
function testLargeOutputTranscript() {
  console.log("\nTest 3: >2KB output via transcriptPath -> archives + emits overwriteResult");
  cleanupToolCache();

  // Create a temporary transcript file
  const transcriptDir = join(STATE_DIR, "test-transcripts");
  mkdirSync(transcriptDir, { recursive: true });
  const transcriptPath = join(transcriptDir, `test-${Date.now()}.jsonl`);

  const largeOutput = [
    "Building project...",
    "Compiling 150 files...",
    ...Array(100).fill("Processing module with some additional text to increase size..."),
    "error: Cannot find module 'foo' at src/index.ts:42:15",
    "warning: unused variable 'bar' at src/utils.ts:10:5",
    ...Array(50).fill("Linking dependencies and generating output files..."),
    "Build failed with exit code 1",
    "Total time: 5.2s",
  ].join("\n");

  const transcriptEntry = {
    toolCallId: "test-3",
    stepIdx: 0,
    output: largeOutput,
  };
  writeFileSync(transcriptPath, JSON.stringify(transcriptEntry) + "\n", "utf8");

  const payload = {
    toolCall: { id: "test-3", name: "run_command", args: { command: "npm run build" } },
    stepIdx: 0,
    transcriptPath,
  };

  const { stdout } = runHook(payload, {
    LOCAL_AIDE_POST_COMPRESS_NO_LLM: "1",
  });

  // Should emit valid JSON with overwriteResult
  let result = null;
  try {
    result = JSON.parse(stdout);
  } catch {}

  assert(result !== null, "Emits valid JSON");
  assert(result && typeof result.overwriteResult === "string", "Has overwriteResult string");
  assert(
    result && result.overwriteResult.length < largeOutput.length,
    "overwriteResult is shorter than original"
  );
  assert(
    result && result.overwriteResult.includes("[Compressed by local-aide:"),
    "overwriteResult contains compression footer"
  );
  assert(
    result && result.overwriteResult.includes("full verbatim output archived at"),
    "overwriteResult contains archive path"
  );

  // Verify archive file was created
  const archiveFiles = existsSync(TOOL_CACHE_DIR)
    ? readdirSync(TOOL_CACHE_DIR).filter((f) => f.endsWith(".log"))
    : [];
  assert(archiveFiles.length > 0, "Archive file created in tool-cache");

  // Verify archive content matches original
  if (archiveFiles.length > 0) {
    const archivePath = join(TOOL_CACHE_DIR, archiveFiles[0]);
    const archiveContent = readFileSync(archivePath, "utf8");
    assert(archiveContent === largeOutput, "Archive content matches original verbatim");
  }

  // Cleanup
  try { unlinkSync(transcriptPath); } catch {}
}

// Test 4: LRU pruning
function testLruPruning() {
  console.log("\nTest 4: LRU pruning");
  cleanupToolCache();
  mkdirSync(TOOL_CACHE_DIR, { recursive: true });

  // Create 105 dummy files to exceed MAX_CACHE_FILES (100)
  for (let i = 0; i < 105; i++) {
    const content = `dummy-${i}-${"x".repeat(100)}`;
    writeFileSync(join(TOOL_CACHE_DIR, `dummy-${i}.log`), content, "utf8");
    // Stagger mtimes
    const path = join(TOOL_CACHE_DIR, `dummy-${i}.log`);
    const now = new Date();
    const mtime = new Date(now.getTime() - (105 - i) * 1000);
    try {
      const { utimesSync } = require("node:fs");
      utimesSync(path, mtime, mtime);
    } catch {}
  }

  // Run a hook that will trigger pruning
  const largeOutput = "y".repeat(3000);
  const payload = {
    toolCall: { id: "test-4", name: "read_file", args: { path: "src/test.ts" } },
    stepIdx: 0,
    toolResult: largeOutput,
  };

  runHook(payload, {
    LOCAL_AIDE_POST_COMPRESS_NO_LLM: "1",
  });

  // Check that file count is <= 100
  const files = existsSync(TOOL_CACHE_DIR)
    ? readdirSync(TOOL_CACHE_DIR).filter((f) => f.endsWith(".log"))
    : [];
  assert(files.length <= 100, `LRU pruning keeps <= 100 files (got ${files.length})`);
}

// Test 5: Error fail-open -> {}
function testErrorFailOpen() {
  console.log("\nTest 5: Error fail-open -> {}");
  cleanupToolCache();

  // Invalid JSON payload
  const { stdout } = runHook({ invalid: true }, {
    LOCAL_AIDE_POST_COMPRESS_NO_LLM: "1",
  });

  assert(stdout.trim() === "", "Invalid payload emits nothing (fail open)");

  // Non-target tool
  const payload = {
    toolCall: { id: "test-5", name: "write_file", args: { path: "src/test.ts" } },
    stepIdx: 0,
    toolResult: "x".repeat(3000),
  };

  const { stdout: stdout2 } = runHook(payload, {
    LOCAL_AIDE_POST_COMPRESS_NO_LLM: "1",
  });

  assert(stdout2.trim() === "", "Non-target tool emits nothing");
}

// Test 6: Disable flag
function testDisableFlag() {
  console.log("\nTest 6: Disable flag");
  cleanupToolCache();

  const largeOutput = "z".repeat(3000);
  const payload = {
    toolCall: { id: "test-6", name: "read_file", args: { path: "src/test.ts" } },
    stepIdx: 0,
    toolResult: largeOutput,
  };

  const { stdout } = runHook(payload, {
    LOCAL_AIDE_DISABLE_POST_COMPRESS: "1",
  });

  assert(stdout.trim() === "", "Disable flag emits nothing");
}

// Test 7: Already compressed output
function testAlreadyCompressed() {
  console.log("\nTest 7: Already compressed output");
  cleanupToolCache();

  const compressedOutput = "[Auto-compacted by local-aide]\n" + "x".repeat(3000);
  const payload = {
    toolCall: { id: "test-7", name: "read_file", args: { path: "src/test.ts" } },
    stepIdx: 0,
    toolResult: compressedOutput,
  };

  const { stdout } = runHook(payload, {
    LOCAL_AIDE_POST_COMPRESS_NO_LLM: "1",
  });

  assert(stdout.trim() === "", "Already compressed output emits nothing");
}

// Run all tests
console.log("=== Verifying post-compress-hook.mjs ===");

try {
  testSmallOutput();
  testSkillDocPath();
  testLargeOutputTranscript();
  testLruPruning();
  testErrorFailOpen();
  testDisableFlag();
  testAlreadyCompressed();
} catch (err) {
  console.error("\nUnexpected error during tests:", err);
  failed++;
} finally {
  try { rmSync(TEST_STATE_DIR, { recursive: true, force: true }); } catch {}
}

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);

if (failed > 0) {
  process.exit(1);
}

console.log("\nAll tests passed!");
process.exit(0);