import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getLocalAiDisabledReason } from "./training-guard.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");
const STATE_DIR = join(ROOT_DIR, "state");
const SCRIPT_PATH = join(ROOT_DIR, "local-aide.ps1");

function getArg(flag, fallback = "") {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

function getMultiArg(flag) {
  const out = [];
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] === flag && process.argv[i + 1]) {
      out.push(process.argv[i + 1]);
    }
  }
  return out;
}

function runGit(repoDir, args) {
  return execFileSync("git", ["-C", repoDir, ...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 60000,
  }).trim();
}

function draftMessageWithQwen(repoDir) {
  const payload = JSON.stringify({
    gitDiff: true,
    repoDir,
    staged: true,
    prompt:
      "Write ONLY a single concise imperative git commit subject line (<=72 characters, no quotes, no markdown, no code fences, no body) summarizing these staged changes.",
  });
  const res = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SCRIPT_PATH, "-StdinJson"],
    { input: payload, encoding: "utf8", windowsHide: true, timeout: 150000 }
  );
  if (res.status === 0 && res.stdout) {
    const line = String(res.stdout)
      .split(/\r?\n/)[0]
      .replace(/^["'`]+|["'`]+$/g, "")
      .trim()
      .slice(0, 72);
    if (line) return line;
  }
  return "Update project files";
}

async function main() {
  const repoDir = getArg("--repo", process.cwd());
  const action = getArg("--action", "commit_and_push").toLowerCase();
  const explicitMsg = getArg("--message", "").trim();
  const remote = getArg("--remote", "origin").trim() || "origin";
  const branch = getArg("--branch", "HEAD").trim() || "HEAD";
  const files = getMultiArg("--file");

  const disabled = await getLocalAiDisabledReason();
  if (disabled) {
    process.stderr.write(
      `local-git: Local AI disabled (${disabled}). Proceed with standard git directly.\n`
    );
    process.exit(1);
  }

  if (action === "status") {
    const st = runGit(repoDir, ["status", "--short"]);
    const head = runGit(repoDir, ["log", "-n", "3", "--oneline"]);
    process.stdout.write(`STATUS:\n${st || "(clean)"}\n\nRECENT:\n${head}\n`);
    return;
  }

  const outLines = [];
  if (action === "commit" || action === "commit_and_push") {
    if (files.length > 0) {
      runGit(repoDir, ["add", "--", ...files]);
    } else {
      runGit(repoDir, ["add", "-A"]);
    }
    const stagedList = runGit(repoDir, ["diff", "--staged", "--name-only"]);
    if (!stagedList) {
      outLines.push("Nothing staged to commit.");
    } else {
      const msg = explicitMsg || draftMessageWithQwen(repoDir);
      const commitOut = runGit(repoDir, ["commit", "-m", msg]);
      outLines.push(`COMMITTED: ${msg}`);
      if (commitOut) outLines.push(commitOut.split(/\r?\n/)[0]);
    }
  }

  if (action === "push" || action === "commit_and_push") {
    const pushOut = runGit(repoDir, ["push", remote, branch]);
    outLines.push(`PUSHED: ${remote} ${branch}${pushOut ? ` (${pushOut})` : ""}`);
  }

  const head = runGit(repoDir, ["log", "-n", "1", "--oneline"]);
  outLines.push(`HEAD: ${head}`);
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(join(STATE_DIR, "last-call.txt"), now, "utf8");
    writeFileSync(join(STATE_DIR, "last-llm-call.txt"), now, "utf8");
  } catch {}
  process.stdout.write(outLines.filter(Boolean).join("\n") + "\n");
}

main().catch((err) => {
  process.stderr.write((err?.stderr || err?.message || String(err)) + "\n");
  process.exit(1);
});
