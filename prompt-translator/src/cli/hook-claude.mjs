import { runTurn } from "../core/orchestrator.mjs";
import { redactSecrets } from "../core/redactor.mjs";
import { appendErrorLog, loadRuntimeConfig } from "../adapters/config.mjs";
import { encodeClaudeOutput, parseClaudeInput, resolvePromptHookDialect } from "../adapters/editor-claude.mjs";
import { createLiveTurnPorts } from "../adapters/hook-ports.mjs";
import { createPendingStore } from "../adapters/state-store.mjs";
import { appendTelemetryEvent } from "../adapters/telemetry-store.mjs";

// UserPromptSubmit hook for Claude Code and Codex: `hook-claude.mjs --host claude|codex`.
const hostIdx = process.argv.indexOf("--host");
const host = hostIdx >= 0 ? process.argv[hostIdx + 1] : "claude";
resolvePromptHookDialect(host);

if (process.argv.includes("--health-check")) {
  process.stdout.write("{}\n");
  process.exit(0);
}

let rawStdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  rawStdin += chunk;
});

process.stdin.on("end", async () => {
  let homeDir = null;
  try {
    const config = loadRuntimeConfig();
    homeDir = config.homeDir;
    const request = parseClaudeInput(rawStdin, host);
    const action = await runTurn(request, createLiveTurnPorts(config, createPendingStore(config.homeDir)));
    if (action.kind === "fallback_active_model") {
      appendErrorLog(config.homeDir, {
        hook: host,
        code: action.unavailableCode,
        reason: action.unavailableReason,
        model: config.model,
        promptLen: request.rawPrompt.length,
      });
    }
    process.stdout.write(`${JSON.stringify(encodeClaudeOutput(action, host))}\n`);
  } catch (err) {
    if (homeDir) {
      appendErrorLog(homeDir, { hook: host, error: redactSecrets(err?.stack || err?.message || String(err)) });
      if (process.env.PROMPT_TRANSLATOR_DISABLE_TELEMETRY !== "1") {
        appendTelemetryEvent(homeDir, { editor: host, outcome: "error", code: "hook_exception" });
      }
    }
    process.stdout.write("{}\n");
  }
  process.exit(0);
});
