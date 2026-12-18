#!/usr/bin/env node
/**
 * jexec.mjs — shell output shrinker wrapper for hosts without native PostToolUse shell overwrite (Cursor, Claude).
 *
 * Usage: node hooks/jexec.mjs [--host cursor|claude|antigravity|codex] [--cap <bytes>] [--no-llm] --b64 <base64 cmd>
 *
 * Runs the decoded command in the same shell the host would use (PowerShell on Windows; Git Bash on Windows for
 * Claude when present; /bin/bash or /bin/sh on POSIX). When combined output exceeds the cap (default 2048B),
 * archives verbatim output to LOCAL_AIDE_STATE_DIR/tool-cache/<sha12>.log and prints the post-compress distill +
 * archive path within the cap; otherwise prints raw stdout/stderr verbatim. Preserves the child exit code.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { distill } from "../local-aide/scripts/post-compress-hook.mjs";

function argVal(flag, def = "") {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0) {
    const next = process.argv[idx + 1];
    if (next !== undefined && !next.startsWith("--")) return next;
  }
  const prefix = `${flag}=`;
  const eq = process.argv.find((a) => String(a).startsWith(prefix));
  if (eq) return eq.slice(prefix.length);
  return def;
}

function findGitBash() {
  const candidates = [
    process.env.CLAUDE_CODE_GIT_BASH_PATH,
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function resolveShellInvocation(host, command) {
  if (process.platform === "win32") {
    if (host === "claude") {
      const gitBash = findGitBash();
      if (gitBash) return { exe: gitBash, args: ["-c", command] };
    }
    const wrapped = [
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
      "$OutputEncoding = [System.Text.Encoding]::UTF8",
      "$global:LASTEXITCODE = 0",
      command,
      "if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
      "if (-not $?) { exit 1 }",
    ].join("\n");
    const encoded = Buffer.from(wrapped, "utf16le").toString("base64");
    return { exe: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded] };
  }
  const sh = existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
  return { exe: sh, args: ["-c", command] };
}

function runChild(exe, args) {
  return new Promise((resolvePromise) => {
    const child = spawn(exe, args, {
      cwd: process.cwd(),
      env: process.env,
      stdio: ["inherit", "pipe", "pipe"],
      windowsHide: true,
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    const combinedChunks = [];

    child.stdout.on("data", (buf) => {
      stdoutChunks.push(buf);
      combinedChunks.push(buf);
    });
    child.stderr.on("data", (buf) => {
      stderrChunks.push(buf);
      combinedChunks.push(buf);
    });
    child.on("error", (err) => {
      resolvePromise({
        code: 127,
        stdout: Buffer.alloc(0),
        stderr: Buffer.from(`jexec: failed to spawn ${exe}: ${err?.message || err}\n`, "utf8"),
        combined: Buffer.from(`jexec: failed to spawn ${exe}: ${err?.message || err}\n`, "utf8"),
      });
    });
    child.on("close", (code, signal) => {
      resolvePromise({
        code: typeof code === "number" ? code : signal ? 1 : 0,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
        combined: Buffer.concat(combinedChunks),
      });
    });
  });
}

async function main() {
  const b64 = argVal("--b64", "").trim();
  if (!b64) {
    process.stderr.write("Usage: node hooks/jexec.mjs [--host cursor|claude|antigravity|codex] [--cap <bytes>] [--no-llm] --b64 <base64>\n");
    process.exit(2);
  }

  let command;
  try {
    command = Buffer.from(b64, "base64").toString("utf8");
  } catch (err) {
    process.stderr.write(`jexec: invalid --b64 payload: ${err?.message || err}\n`);
    process.exit(2);
  }

  const host = (argVal("--host", "") || process.env.LOCAL_AIDE_PLATFORM || "cursor").trim().toLowerCase();
  const rawCap = Number(argVal("--cap", "") || process.env.LOCAL_AIDE_POST_COMPRESS_BYTES || 2048);
  const capBytes = Number.isFinite(rawCap) && rawCap > 0 ? Math.round(rawCap) : 2048;
  const noLlm = process.argv.includes("--no-llm") || process.env.LOCAL_AIDE_POST_COMPRESS_NO_LLM === "1";

  const { exe, args } = resolveShellInvocation(host, command);
  const res = await runChild(exe, args);

  if (process.env.LOCAL_AIDE_DISABLE_POST_COMPRESS === "1" || res.combined.length <= capBytes) {
    if (res.stdout.length > 0) process.stdout.write(res.stdout);
    if (res.stderr.length > 0) process.stderr.write(res.stderr);
    process.exit(res.code);
  }

  const rawText = res.combined.toString("utf8");
  const compressed = await distill(rawText, {
    toolName: "jexec",
    thresholdBytes: capBytes,
    capBytes,
    noLlm,
  });

  if (compressed.compressed) {
    process.stdout.write(compressed.text + (compressed.text.endsWith("\n") ? "" : "\n"));
  } else {
    if (res.stdout.length > 0) process.stdout.write(res.stdout);
    if (res.stderr.length > 0) process.stderr.write(res.stderr);
  }
  process.exit(res.code);
}

main().catch((err) => {
  process.stderr.write(`jexec: unexpected error: ${err?.message || err}\n`);
  process.exit(1);
});
