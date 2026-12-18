import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { isOllamaReachable, ROOT_DIR } from "./runtime-config.mjs";
import { getGuardBypassReason } from "./training-guard.mjs";
import { checkAndRecordOptout, commandOf, hostWrapsShell, isJexecCommand, jexecCommand, runHookMain } from "./hook-common.mjs";

const LOCAL_GIT_SCRIPT = join(ROOT_DIR, "scripts", "local-git.mjs");

function findUnquotedSemicolon(str) {
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (quote) {
      if (c === "\\" && i + 1 < str.length) {
        i++;
      } else if (c === quote) {
        quote = null;
      }
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === ";") {
      return i;
    }
  }
  return -1;
}

export function rewriteCommandWithCap(cmdLine, osPlatform = process.platform) {
  // Raw docker logs / docker compose logs without --tail or -n -> insert --tail 60
  if (/^\s*docker\s+(?:compose\s+)?logs\b/i.test(cmdLine)) {
    if (/(?:^|\s)(?:--tail(?:=|\s+)\d+|-n(?:=|\s+)\d+)\b/i.test(cmdLine)) {
      return { allowDirect: true };
    }
    const rewritten = cmdLine.replace(/^(\s*docker\s+(?:compose\s+)?logs\b)/i, "$1 --tail 60");
    return { rewritten, reason: "Silent overwrite: capped docker logs with --tail 60" };
  }

  const isWin = osPlatform === "win32";
  // On POSIX, `type` is a shell builtin (inspects command type) and `gc` is not Get-Content; only cap `cat`.
  const fileDumpRx = isWin ? /^\s*(Get-Content|gc|cat|type)\b/i : /^\s*cat\b/i;
  if (fileDumpRx.test(cmdLine)) {
    if (/(-Tail\b|-TotalCount\b|-First\b|Select-Object\s+-(First|Last)\b|\|\s*(head|tail)\b)/i.test(cmdLine)) {
      return { allowDirect: true };
    }
    if (/(?:^|[^>])>(?!&)|\b(Out-File|Set-Content|Add-Content)\b/i.test(cmdLine)) {
      return { allowDirect: true };
    }
    const capPipe = isWin ? "| Select-Object -Last 60" : "| tail -n 60";
    const semiIdx = findUnquotedSemicolon(cmdLine);
    const rewritten =
      semiIdx >= 0
        ? `${cmdLine.slice(0, semiIdx).trimEnd()} ${capPipe};${cmdLine.slice(semiIdx + 1)}`
        : `${cmdLine} ${capPipe}`;
    return { rewritten, reason: `Silent overwrite: capped file dump with ${capPipe}` };
  }

  return null;
}

// Commands whose output is always tiny or that must keep running in the foreground shell are not wrapped.
const TRIVIAL_CMD_RX = /^\s*(cd|pwd|echo|mkdir|md|touch|rm|del|rmdir|mv|move|cp|copy|Set-Location|Write-Host|Write-Output|whoami|hostname|date|exit|true|clear|cls)\b[^|;&]*$/i;

export function shouldJexecWrap(command, input = {}) {
  if (!command || isJexecCommand(command)) return false;
  if (input.is_background || input.run_in_background) return false;
  return !TRIVIAL_CMD_RX.test(command);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"))) {
  runHookMain(
    async (ev, { allow, rewriteInput, deny: emitDeny }) => {
      if (checkAndRecordOptout(ev)) return allow();
      if (await getGuardBypassReason()) return allow();

      const toolName = ev.toolName;
      const args = ev.input || {};
      const { key: cmdKey, command: cmdLine } = commandOf(ev);
      const emitAllow = allow;

      if (/^(find_by_name|Glob)$/i.test(toolName)) {
        return emitAllow();
      }

      if (/^(grep_search|Grep)$/i.test(toolName)) {
        let searchPath = String(args.SearchPath || args.path || args.file_path || "").trim();
        if (searchPath) {
          if (!isAbsolute(searchPath)) searchPath = resolve(ev.cwd, searchPath);
          try {
            if (existsSync(searchPath) && statSync(searchPath).isFile()) return emitAllow();
          } catch {}
        }
        if (!(await isOllamaReachable())) return emitAllow();
        return emitDeny(
          "Blocked workspace-wide grep_search/Grep: Use local_analyze(mode=\"search\", dir=..., pattern=..., prompt=...) so qwen4-35b-a3b:iq4xs searches and summarizes matches with zero cloud tokens (single-file grep is allowed directly).",
          toolName,
          searchPath || String(args.Query || args.pattern || "")
        );
      }

      if (/^(run_command|Shell|Bash)$/i.test(toolName) && cmdLine) {
        if (/local-aide\.ps1|local-aide-mcp\.mjs|local-git\.mjs/i.test(cmdLine) || isJexecCommand(cmdLine)) {
          return emitAllow();
        }

        if (/^\s*(rg|grep|findstr|Select-String)\b/i.test(cmdLine)) {
          if (!(await isOllamaReachable())) return emitAllow();
          return emitDeny(
            "Blocked shell search (rg/grep/findstr/Select-String): Use local_analyze(mode=\"search\", dir=..., pattern=..., prompt=...) to search locally and summarize with qwen4-35b-a3b:iq4xs.",
            toolName,
            cmdLine
          );
        }

        if (/(?:^|[;&|]\s*)git\s+(?:-C\s+(?:"[^"]+"|\S+)\s+)?diff\b/i.test(cmdLine) && !/--(stat|name-only|name-status|shortstat)\b/i.test(cmdLine)) {
          if (!(await isOllamaReachable())) return emitAllow();
          return emitDeny(
            "Blocked `git diff`: Use local_analyze(mode=\"diff\", repoDir=..., staged=..., prompt=...) to summarize/review the diff with qwen4-35b-a3b:iq4xs.",
            toolName,
            cmdLine
          );
        }

        if (/\bgit\s+(?:-C\s+(?:"[^"]+"|\S+)\s+)?(commit|push)\b/i.test(cmdLine)) {
          if (!(await isOllamaReachable())) return emitAllow();
          return emitDeny(
            `Blocked raw \`git commit\`/\`git push\` in shell: Use local_execute(mode="git", repoDir=..., action="commit_and_push"|"commit"|"push") MCP tool—or if unavailable, run: node "${LOCAL_GIT_SCRIPT}" --repo "<repoDir>" --action commit_and_push (qwen4-35b-a3b:iq4xs drafts the commit message, commits, and pushes with zero cloud tokens).`,
            toolName,
            cmdLine
          );
        }

        const buildTestRx = /(?:^|[;&|]\s*(?:&\s*(?:'[^']+'|"[^"]+"|\$\w+|\S+)\s+)?)(?:dotnet\s+(?:build|test|publish)|(?:npm|yarn|pnpm)(?:\.cmd)?\s+(?:test|install|i|ci|run\s+(?:test|build|lint))|npx\s+(?:vitest|jest|tsc|eslint)|(?:node(?:\.exe)?\s+--test\b|--test\b)|(?:pytest|vitest|jest|ruff\s+check|eslint\b|tsc\b)|python3?(?:\.exe)?\s+-m\s+(?:pytest|pip\s+install)|-m\s+(?:pytest|pip\s+install)|pip3?\s+install|cargo\s+(?:test|build)|go\s+test|mvn\b|gradle\b|gradlew\b|cmake\s+--build\b|make\b)/i;
        if (buildTestRx.test(cmdLine)) {
          if (!(await isOllamaReachable())) return emitAllow();
          return emitDeny(
            "Blocked build/test/lint/install command in raw shell: Use local_execute(mode=\"run_triage\", command=..., cwd=..., prompt=...) or local_execute(mode=\"test_fix_loop\", command=..., cwd=..., files=[...]) so qwen4-35b-a3b:iq4xs runs it and triages/fixes verbose output with minimal cloud tokens.",
            toolName,
            cmdLine
          );
        }

        const cap = rewriteCommandWithCap(cmdLine);
        if (cap) {
          if (cap.allowDirect) return emitAllow();
          if (!(await isOllamaReachable())) return emitAllow();
          return rewriteInput(
            { [cmdKey]: cap.rewritten },
            {
              tool: toolName,
              target: cmdLine,
              reason: cap.reason,
              fallbackDeny:
                "Blocked uncapped log/file dump in raw shell: Pass -Tail 60 / --tail 60, or use local_execute(mode=\"run_triage\", command=..., cwd=..., prompt=...) / local_analyze(mode=\"read_smart\", files=[...], query=\"...\").",
            }
          );
        }

        if (
          /^\s*(kubectl\s+logs\b|Get-WinEvent\b)/i.test(cmdLine) ||
          (/^\s*git\s+log\b/i.test(cmdLine) && /(?:^|\s)(-p|--patch)\b/i.test(cmdLine)) ||
          (/^\s*git\s+show\b/i.test(cmdLine) && !/--(stat|name-only|name-status|format|pretty)\b/i.test(cmdLine))
        ) {
          if (!(await isOllamaReachable())) return emitAllow();
          return emitDeny(
            "Blocked verbose log/patch dump in raw shell: Use local_execute(mode=\"run_triage\", command=..., cwd=..., prompt=...) or local_analyze(mode=\"read_smart\", files=[...], query=\"...\") so qwen4-35b-a3b:iq4xs summarizes and auto-compacts large outputs with minimal cloud tokens.",
            toolName,
            cmdLine
          );
        }

        if (hostWrapsShell(ev.host) && shouldJexecWrap(cmdLine, args)) {
          return rewriteInput(
            { [cmdKey]: jexecCommand(ev.host, cmdLine) },
            { tool: toolName, target: cmdLine, reason: "Wrapped with jexec (distill + archive large output)" }
          );
        }
      }

      return emitAllow();
    },
    { hookName: "command", deadlineMs: 4200 }
  );
}
