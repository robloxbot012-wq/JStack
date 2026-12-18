import { spawnSync } from "node:child_process";

export const GRAPHIFY_DELTA_PREFIX = "[Auto-Graphify Delta]";

/**
 * Fetch the pending Auto-Graphify delta by running the configured command
 * (config.graphifyDeltaCommand: argv array; "{workspaceRoot}" is substituted).
 * Never invents content: every non-ok outcome is reported as such.
 * @param {ReturnType<import("./config.mjs").loadRuntimeConfig>} config
 * @param {{ workspaceRoot: string | null }} scope
 * @returns {{ status: "ok", text: string } | { status: "empty" } | { status: "unconfigured" } | { status: "error", reason: string }}
 */
export function fetchGraphifyDelta(config, { workspaceRoot }) {
  const command = config.graphifyDeltaCommand;
  if (!command) return { status: "unconfigured" };
  if (!workspaceRoot && command.some((part) => part.includes("{workspaceRoot}"))) {
    return { status: "error", reason: "workspaceRoot argument required by graphifyDeltaCommand" };
  }
  const [file, ...args] = command.map((part) => part.replaceAll("{workspaceRoot}", workspaceRoot ?? ""));
  const res = spawnSync(file, args, {
    cwd: workspaceRoot || undefined,
    encoding: "utf8",
    timeout: config.graphifyDeltaTimeoutMs,
    windowsHide: true,
  });
  if (res.error) return { status: "error", reason: res.error.code || res.error.message };
  if (res.status !== 0) {
    const stderr = String(res.stderr || "").trim().split(/\r?\n/).pop() || "";
    return { status: "error", reason: `exit ${res.status}${stderr ? `: ${stderr.slice(0, 200)}` : ""}` };
  }
  const text = String(res.stdout || "").trim();
  return text ? { status: "ok", text } : { status: "empty" };
}

/**
 * Render a delta result as one turn_context section, or null when there is nothing to say:
 * no pending delta, or the delta feature is off (no command configured). A configured
 * command that fails is always reported.
 * @param {ReturnType<typeof fetchGraphifyDelta>} delta
 * @returns {string | null}
 */
export function renderGraphifyDeltaSection(delta) {
  if (delta.status === "ok") {
    return delta.text.startsWith(GRAPHIFY_DELTA_PREFIX) ? delta.text : `${GRAPHIFY_DELTA_PREFIX}\n${delta.text}`;
  }
  if (delta.status === "error") return `${GRAPHIFY_DELTA_PREFIX} unavailable: ${delta.reason}`;
  return null;
}
