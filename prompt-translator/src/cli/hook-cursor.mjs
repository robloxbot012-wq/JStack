import { runTurn } from "../core/orchestrator.mjs";
import { redactSecrets } from "../core/redactor.mjs";
import { appendErrorLog, loadRuntimeConfig } from "../adapters/config.mjs";
import { encodeCursorOutput, parseCursorInput } from "../adapters/editor-cursor.mjs";
import { createLiveTurnPorts } from "../adapters/hook-ports.mjs";
import { createPendingStore } from "../adapters/state-store.mjs";
import { appendTelemetryEvent } from "../adapters/telemetry-store.mjs";

if (process.argv.includes("--health-check")) {
  process.stdout.write('{"continue":true}\n');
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
    const request = parseCursorInput(rawStdin);
    const store = createPendingStore(config.homeDir);
    const action = await runTurn(request, createLiveTurnPorts(config, store));

    // Log non-crash local AI failures
    if (action.kind === "fallback_active_model") {
      appendErrorLog(config.homeDir, {
        hook: "cursor",
        code: action.unavailableCode,
        reason: action.unavailableReason,
        model: config.model,
        promptLen: request.rawPrompt.length,
      });
    }
    if (action.kind === "pass_through" && typeof action.reason === "string" && action.reason.startsWith("fallback_auto_passthrough:")) {
      appendErrorLog(config.homeDir, {
        hook: "cursor",
        code: action.reason.split(":")[1] || "fallback",
        reason: action.reason,
        model: config.model,
        promptLen: request.rawPrompt.length,
      });
    }

    const out = encodeCursorOutput(action);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch (err) {
    if (homeDir) {
      appendErrorLog(homeDir, {
        hook: "cursor",
        error: redactSecrets(err?.stack || err?.message || String(err)),
      });
      if (process.env.PROMPT_TRANSLATOR_DISABLE_TELEMETRY !== "1") {
        appendTelemetryEvent(homeDir, {
          editor: "cursor",
          outcome: "error",
          code: "hook_exception",
        });
      }
    }
    process.stdout.write('{"continue":true}\n');
  }
  process.exit(0);
});
