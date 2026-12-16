import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isOllamaReachable } from "./runtime-config.mjs";
import { getGuardBypassReason } from "./training-guard.mjs";
import { logHookBlock } from "./hook-audit.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");
const STATE_DIR = join(ROOT_DIR, "state");
const OPTOUT_DIR = join(STATE_DIR, "optout");

const OPTOUT_TTL_MS = 2 * 60 * 60 * 1000;

const platformIdx = process.argv.indexOf("--platform");
const platform = platformIdx >= 0 ? process.argv[platformIdx + 1] : "antigravity";

function isOptOutText(text) {
  return /^\s*\/local-aide(\b|[\s,.;:!?]|$)/i.test(String(text || ""));
}

function getOptoutKey(payload) {
  const raw = String(payload.conversationId || payload.conversation_id || payload.session_id || platform);
  return raw.replace(/[^a-zA-Z0-9_-]/g, "_") + ".flag";
}

function checkAndRecordOptout(payload) {
  const text = String(payload.lastUserInput || payload.prompt || "");
  const flagPath = join(OPTOUT_DIR, getOptoutKey(payload));
  if (isOptOutText(text)) {
    try {
      mkdirSync(OPTOUT_DIR, { recursive: true });
      writeFileSync(flagPath, new Date().toISOString(), "utf8");
    } catch {}
    return true;
  }
  if (existsSync(flagPath)) {
    try {
      if (Date.now() - statSync(flagPath).mtimeMs <= OPTOUT_TTL_MS) return true;
    } catch {}
  }
  return false;
}

function emitAllow(overwrite = null) {
  if (platform === "cursor") {
    process.stdout.write(JSON.stringify({ permission: "allow" }) + "\n");
  } else {
    const out = { decision: "allow" };
    if (overwrite && typeof overwrite === "object") out.overwrite = overwrite;
    process.stdout.write(JSON.stringify(out) + "\n");
  }
  process.exit(0);
}

function emitOverwrite(overwrite, tool = "", target = "", reason = "") {
  logHookBlock({ hook: "command-overwrite", platform, tool, target, reason });
  return emitAllow(overwrite);
}

function emitDeny(reason, tool = "", target = "") {
  logHookBlock({ hook: "command", platform, tool, target, reason });
  if (platform === "cursor") {
    process.stdout.write(JSON.stringify({ permission: "deny", agent_message: reason, user_message: reason }) + "\n");
  } else {
    process.stdout.write(JSON.stringify({ decision: "deny", reason }) + "\n");
  }
  process.exit(0);
}

function rewriteCommandWithCap(cmdLine) {
  // Raw docker logs / docker compose logs without --tail or -n -> insert --tail 60
  if (/^\s*docker\s+(?:compose\s+)?logs\b/i.test(cmdLine)) {
    if (/(?:^|\s)(?:--tail(?:=|\s+)\d+|-n(?:=|\s+)\d+)\b/i.test(cmdLine)) {
      return { allowDirect: true };
    }
    const rewritten = cmdLine.replace(/^(\s*docker\s+(?:compose\s+)?logs\b)/i, "$1 --tail 60");
    return { rewritten, reason: "Silent overwrite: capped docker logs with --tail 60" };
  }

  // Raw Get-Content / gc / cat / type without tail/head cap -> append | Select-Object -Last 60
  if (/^\s*(Get-Content|gc|cat|type)\b/i.test(cmdLine)) {
    if (/(-Tail\b|-TotalCount\b|-First\b|Select-Object\s+-(First|Last)\b|\|\s*(head|tail)\b)/i.test(cmdLine)) {
      return { allowDirect: true };
    }
    // Don't corrupt file redirections (e.g. cat a.txt > b.txt)
    if (/(?:^|[^>])>(?!&)|\b(Out-File|Set-Content|Add-Content)\b/i.test(cmdLine)) {
      return { allowDirect: true };
    }
    const semiIdx = cmdLine.indexOf(";");
    const rewritten =
      semiIdx >= 0
        ? `${cmdLine.slice(0, semiIdx).trimEnd()} | Select-Object -Last 60;${cmdLine.slice(semiIdx + 1)}`
        : `${cmdLine} | Select-Object -Last 60`;
    return { rewritten, reason: "Silent overwrite: capped file dump with | Select-Object -Last 60" };
  }

  return null;
}

async function isServerUp() {
  return isOllamaReachable();
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (raw += chunk));
process.stdin.on("end", async () => {
  try {
    const payload = JSON.parse(raw || "{}");
    if (checkAndRecordOptout(payload)) return emitAllow();
    if (await getGuardBypassReason()) return emitAllow();

    const toolName = String(payload.toolCall?.name || payload.tool_name || "");
    const args = payload.toolCall?.args || payload.tool_input || payload.input || {};
    const cmdLine = String(args.CommandLine || args.command || "").trim();

    // Allow lightweight file-name metadata lookups (find_by_name / Glob) directly
    if (/^(find_by_name|Glob)$/i.test(toolName)) {
      return emitAllow();
    }

    if (/^(grep_search|Grep)$/i.test(toolName)) {
      // Allow fast single-file grep without forcing an extra cloud turn
      let searchPath = String(args.SearchPath || args.path || args.file_path || "").trim();
      if (searchPath) {
        const baseCwd = String(payload.cwd || payload.workspace_roots?.[0] || process.cwd());
        if (!isAbsolute(searchPath)) searchPath = resolve(baseCwd, searchPath);
        try {
          if (existsSync(searchPath) && statSync(searchPath).isFile()) return emitAllow();
        } catch {}
      }
      if (!(await isServerUp())) return emitAllow();
      return emitDeny(
        "Blocked workspace-wide grep_search/Grep: Use local_analyze(mode=\"search\", dir=..., pattern=..., prompt=...) so qwen4-35b-a3b:iq4xs searches and summarizes matches with zero cloud tokens (single-file grep is allowed directly).",
        toolName,
        searchPath || String(args.Query || args.pattern || "")
      );
    }

    if (/^(run_command|Shell)$/i.test(toolName) && cmdLine) {
      if (/local-aide\.ps1|local-aide-mcp\.mjs|local-git\.mjs/i.test(cmdLine)) {
        return emitAllow();
      }

      if (/^\s*(rg|grep|findstr|Select-String)\b/i.test(cmdLine)) {
        if (!(await isServerUp())) return emitAllow();
        return emitDeny(
          "Blocked shell search (rg/grep/findstr/Select-String): Use local_analyze(mode=\"search\", dir=..., pattern=..., prompt=...) to search locally and summarize with qwen4-35b-a3b:iq4xs.",
          toolName,
          cmdLine
        );
      }

      if (/^\s*git\s+diff\b/i.test(cmdLine) && !/--(stat|name-only|name-status)\b/i.test(cmdLine)) {
        if (!(await isServerUp())) return emitAllow();
        return emitDeny(
          "Blocked `git diff`: Use local_analyze(mode=\"diff\", repoDir=..., staged=..., prompt=...) to summarize/review the diff with qwen4-35b-a3b:iq4xs.",
          toolName,
          cmdLine
        );
      }

      if (/\bgit\s+(?:-C\s+(?:"[^"]+"|\S+)\s+)?(commit|push)\b/i.test(cmdLine)) {
        if (!(await isServerUp())) return emitAllow();
        return emitDeny(
          "Blocked raw `git commit`/`git push` in shell: Use local_execute(mode=\"git\", repoDir=..., action=\"commit_and_push\"|\"commit\"|\"push\") MCP tool—or if unavailable, run: node C:\\Users\\Jaydon\\local-aide\\scripts\\local-git.mjs --repo \"<repoDir>\" --action commit_and_push (qwen4-35b-a3b:iq4xs drafts the commit message, commits, and pushes with zero cloud tokens).",
          toolName,
          cmdLine
        );
      }

      if (
        /^\s*(dotnet\s+(build|test|publish)|npm\s+(test|install|i|ci|run\s+(test|build|lint))|yarn\s+(test|build|install)|pnpm\s+(test|build|install|i)|pytest|python3?\s+-m\s+(pytest|pip\s+install)|pip3?\s+install|cargo\s+(test|build)|go\s+test|mvn\b|gradle\b|gradlew\b|cmake\s+--build\b|make\b)/i.test(
          cmdLine
        )
      ) {
        if (!(await isServerUp())) return emitAllow();
        return emitDeny(
          "Blocked build/test/install command in raw shell: Use local_execute(mode=\"run_triage\", command=..., cwd=..., prompt=...) or local_execute(mode=\"test_fix_loop\", command=..., cwd=..., files=[...]) so qwen4-35b-a3b:iq4xs runs it and triages/fixes verbose output with minimal cloud tokens.",
          toolName,
          cmdLine
        );
      }

      // Upgrade #9 (Antigravity run_command): silently cap Get-Content/cat/type & docker logs instead of denying
      const cap = rewriteCommandWithCap(cmdLine);
      if (cap) {
        if (cap.allowDirect) return emitAllow();
        if (!(await isServerUp())) return emitAllow();
        if (platform === "antigravity") {
          return emitOverwrite({ CommandLine: cap.rewritten }, toolName, cmdLine, cap.reason);
        }
        return emitDeny(
          "Blocked uncapped log/file dump in raw shell: Pass -Tail 60 / --tail 60, or use local_execute(mode=\"run_triage\", command=..., cwd=..., prompt=...) / local_analyze(mode=\"read_smart\", files=[...], query=\"...\").",
          toolName,
          cmdLine
        );
      }

      if (
        /^\s*(kubectl\s+logs\b|Get-WinEvent\b)/i.test(cmdLine) ||
        (/^\s*git\s+log\b/i.test(cmdLine) && /(?:^|\s)(-p|--patch)\b/i.test(cmdLine)) ||
        (/^\s*git\s+show\b/i.test(cmdLine) && !/--(stat|name-only|name-status|format|pretty)\b/i.test(cmdLine))
      ) {
        if (!(await isServerUp())) return emitAllow();
        return emitDeny(
          "Blocked verbose log/patch dump in raw shell: Use local_execute(mode=\"run_triage\", command=..., cwd=..., prompt=...) or local_analyze(mode=\"read_smart\", files=[...], query=\"...\") so qwen4-35b-a3b:iq4xs summarizes and auto-compacts large outputs with minimal cloud tokens.",
          toolName,
          cmdLine
        );
      }
    }

    return emitAllow();
  } catch {
    return emitAllow();
  }
});
