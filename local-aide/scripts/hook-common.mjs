/**
 * Shared boundary for every local-aide hook (guards, opt-out, tracker, post-compress).
 *
 * Host stdin is parsed once into a NormalizedEvent; scripts return a Decision and this module
 * renders it in the host's dialect. All per-host knowledge (field names, output shapes, which
 * rewrites a host honors, which shell it runs) lives in HOST_DIALECTS below and nowhere else.
 *
 * NormalizedEvent: { host, event, toolName, input, output, sessionId, prompt, cwd, model, transcriptPath, toolUseId, raw }
 * Decision:        allow | deny(reason) | rewrite_input(patch) | rewrite_output(text) | context(text)
 */

import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { isTestIsolated, resolveStateDir, ROOT_DIR, writeFileAtomic } from "./runtime-config.mjs";
import { logHookBlock } from "./hook-audit.mjs";

export const OPTOUT_TTL_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_HOOK_DEADLINE_MS = 4200;
export const HOST_IDS = Object.freeze(["antigravity", "cursor", "claude", "codex"]);
export const JEXEC_PATH = resolve(ROOT_DIR, "..", "hooks", "jexec.mjs");

const MCP_TOOL_RX = /^(mcp_|mcp__|MCP[:_]|CallMcpTool$|local_)/;
const NATIVE_EVENT = { pre_tool: "PreToolUse", post_tool: "PostToolUse", turn_start: "UserPromptSubmit", session_start: "SessionStart" };

const hookSpecific = (ev, fields) => ({ hookSpecificOutput: { hookEventName: NATIVE_EVENT[ev.event] || "PreToolUse", ...fields } });
const claudeDeny = (ev, reason) =>
  ev.event === "pre_tool"
    ? hookSpecific(ev, { permissionDecision: "deny", permissionDecisionReason: reason })
    : { decision: "block", reason };
const claudeContext = (ev, text) => hookSpecific(ev, { additionalContext: text });

// One row per host. rewriteInput/rewriteOutput === null means the host cannot do it:
// rewrite_input falls back to deny-with-redirect, rewrite_output falls back to allow.
// jexecShell: wrap shell commands with hooks/jexec.mjs so output is distilled before the model sees it.
const HOST_DIALECTS = {
  antigravity: {
    jexecShell: false,
    jexecPrefix: "",
    stripsReadRange: false,
    allow: (ev) => (ev.event === "post_tool" ? null : ev.event === "turn_start" ? { continue: true } : ev.event === "pre_tool" || ev.event === "subagent_start" ? { decision: "allow" } : {}),
    deny: (ev, reason) => ({ decision: "deny", reason }),
    rewriteInput: (ev, patch) => ({ decision: "allow", overwrite: patch }),
    rewriteOutput: (ev, text) => ({ overwriteResult: text }),
    context: (ev, text) => ({ injectSteps: [{ systemMessage: { systemMessage: text } }] }),
  },
  cursor: {
    jexecShell: true,
    jexecPrefix: process.platform === "win32" ? "& " : "",
    stripsReadRange: true,
    allow: (ev) => (ev.event === "post_tool" ? null : ev.event === "turn_start" ? { continue: true } : ev.event === "pre_tool" || ev.event === "subagent_start" ? { permission: "allow" } : {}),
    deny: (ev, reason) => ({ permission: "deny", agent_message: reason, user_message: reason }),
    rewriteInput: (ev, patch) => ({ permission: "allow", updated_input: { ...ev.input, ...patch } }),
    rewriteOutput: (ev, text) => (MCP_TOOL_RX.test(ev.toolName) ? { updated_mcp_tool_output: text } : null),
    context: (ev, text) => (ev.event === "turn_start" ? { continue: true, additional_context: text } : { additional_context: text }),
  },
  claude: {
    jexecShell: true,
    jexecPrefix: "",
    stripsReadRange: false,
    allow: (ev) => (ev.event === "post_tool" ? null : {}),
    deny: claudeDeny,
    rewriteInput: (ev, patch) => hookSpecific(ev, { permissionDecision: "allow", updatedInput: { ...ev.input, ...patch } }),
    rewriteOutput: (ev, text) => hookSpecific(ev, { [MCP_TOOL_RX.test(ev.toolName) ? "updatedMCPToolOutput" : "updatedToolOutput"]: text }),
    context: claudeContext,
  },
  codex: {
    jexecShell: false,
    jexecPrefix: "",
    stripsReadRange: false,
    allow: (ev) => (ev.event === "post_tool" ? null : {}),
    deny: claudeDeny,
    rewriteInput: null,
    rewriteOutput: null,
    context: claudeContext,
  },
};

export function argVal(flag, def) {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0) {
    const next = process.argv[idx + 1];
    if (next && !next.startsWith("--")) return next;
  }
  const prefix = `${flag}=`;
  const eq = process.argv.find((a) => String(a).startsWith(prefix));
  if (eq) {
    const val = eq.slice(prefix.length).trim();
    if (val) return val;
  }
  return def;
}

function flagHost() {
  const raw = String(argVal("--host", "") || argVal("--platform", "") || process.env.LOCAL_AIDE_PLATFORM || "").trim().toLowerCase();
  return HOST_IDS.includes(raw) ? raw : "";
}

// Only used when no --host/--platform/LOCAL_AIDE_PLATFORM is given; keys are ones only that host sends.
function sniffHost(p) {
  if (p.toolCall || p.conversationId || p.lastUserInput !== undefined) return "antigravity";
  if (p.cursor_version || p.conversation_id || p.workspace_roots) return "cursor";
  if (p.turn_id || typeof p.tool_response === "string") return "codex";
  if (p.hook_event_name && p.session_id) return "claude";
  return "antigravity";
}

const EVENT_BY_NATIVE = {
  pretooluse: "pre_tool",
  posttooluse: "post_tool",
  userpromptsubmit: "turn_start",
  beforesubmitprompt: "turn_start",
  preinvocation: "turn_start",
  sessionstart: "session_start",
  subagentstart: "subagent_start",
};

// Flattens every host's tool-output shape (string, {stdout,stderr}, {file:{content}}, MCP content blocks) to text.
export function outputText(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map((x) => (typeof x === "string" ? x : x?.text ?? outputText(x) ?? "")).join("\n");
  if (typeof v === "object") {
    if (typeof v.stdout === "string" || typeof v.stderr === "string") {
      return [v.stdout, v.stderr].filter((s) => typeof s === "string" && s).join("\n");
    }
    if (typeof v.file?.content === "string") return v.file.content;
    if (v.content !== undefined) return outputText(v.content);
    if (typeof v.text === "string") return v.text;
    if (typeof v.output === "string") return v.output;
    return JSON.stringify(v);
  }
  return String(v);
}

export function normalizeEvent(payload, { mode = "guard", defaultEvent = "pre_tool" } = {}) {
  const p = payload && typeof payload === "object" ? payload : {};
  let input = p.toolCall?.args ?? p.tool_input ?? p.input ?? null;
  if (typeof input === "string") {
    try { input = JSON.parse(input); } catch { input = null; }
  }
  const native = String(p.hook_event_name || p.hookEventName || "").toLowerCase();
  return {
    host: flagHost() || sniffHost(p),
    event: mode === "optout" ? "turn_start" : EVENT_BY_NATIVE[native] || defaultEvent,
    toolName: String(p.toolCall?.name || p.tool_name || ""),
    input: input && typeof input === "object" ? input : null,
    output: outputText(p.toolResult ?? p.result ?? p.output ?? p.tool_output ?? p.tool_response ?? p.content ?? p.stdout),
    sessionId: String(p.conversationId || p.conversation_id || p.session_id || ""),
    prompt: String(p.lastUserInput || p.prompt || ""),
    cwd: String(p.cwd || p.workspace_roots?.[0] || p.workspacePaths?.[0] || process.cwd()),
    model: String(p.modelName || p.model || ""),
    transcriptPath: String(p.transcriptPath || p.transcript_path || ""),
    toolUseId: p.toolCall?.id || p.toolCallId || p.tool_call_id || p.tool_use_id || undefined,
    raw: p,
  };
}

export function sessionKey(ev) {
  return String(ev.sessionId || "").replace(/[^a-zA-Z0-9_-]/g, "_");
}

// --- shell / read input helpers (tool-schema knowledge, keyed by the input the host actually sent) ---

export function commandOf(ev) {
  const input = ev.input || {};
  const key = "CommandLine" in input ? "CommandLine" : "command";
  return { key, command: String(input[key] || "").trim() };
}

export function readRangePatch(ev, start, count) {
  const input = ev.input || {};
  if (ev.toolName === "Read" || "offset" in input || "limit" in input) return { offset: start, limit: count };
  if ("start_line_one_indexed" in input || "end_line_one_indexed" in input || ev.toolName === "view_file") {
    return { start_line_one_indexed: start, end_line_one_indexed: start + count - 1 };
  }
  return { StartLine: start, EndLine: start + count - 1 };
}

export function hostWrapsShell(host) {
  return Boolean(HOST_DIALECTS[host]?.jexecShell) && existsSync(JEXEC_PATH);
}

export function hostStripsReadRange(host) {
  return Boolean(HOST_DIALECTS[host]?.stripsReadRange);
}

// Command line that runs `command` through jexec in the shell this host uses.
export function jexecCommand(host, command) {
  const b64 = Buffer.from(command, "utf8").toString("base64");
  const fwd = (s) => s.replace(/\\/g, "/");
  const prefix = HOST_DIALECTS[host]?.jexecPrefix || "";
  return `${prefix}"${fwd(process.execPath)}" "${fwd(JEXEC_PATH)}" --host ${host} --b64 ${b64}`;
}

export function isJexecCommand(command) {
  return /jexec\.mjs["']?\s+(?:--host\s+\S+\s+)?--b64\b/.test(String(command || ""));
}

// --- opt-out ---

export function isOptOutText(text) {
  return /^\s*\/local-aide(\b|[\s,.;:!?]|$)/i.test(String(text || ""));
}

export function getOptoutDir() {
  return join(resolveStateDir(), "optout");
}

export function pruneStaleDirFiles(dirPath, maxAgeMs) {
  try {
    if (!existsSync(dirPath)) return;
    const now = Date.now();
    for (const name of readdirSync(dirPath)) {
      const full = join(dirPath, name);
      try {
        const st = statSync(full);
        if (st.isFile() && now - st.mtimeMs > maxAgeMs) {
          unlinkSync(full);
        }
      } catch {}
    }
  } catch {}
}

export function checkAndRecordOptout(ev) {
  const optoutDir = getOptoutDir();
  const flagPath = join(optoutDir, `${sessionKey(ev) || ev.host}.flag`);

  if (isOptOutText(ev.prompt)) {
    if (!isTestIsolated()) {
      try {
        mkdirSync(optoutDir, { recursive: true });
        writeFileAtomic(flagPath, new Date().toISOString());
        if (Math.random() < 0.05) pruneStaleDirFiles(optoutDir, OPTOUT_TTL_MS * 2);
      } catch {}
    }
    return true;
  }

  if (existsSync(flagPath)) {
    try {
      if (Date.now() - statSync(flagPath).mtimeMs <= OPTOUT_TTL_MS) return true;
    } catch {}
  }
  return false;
}

// --- emitters ---

export function createHookEmitters(getEvent, hookName = "guard") {
  let emitted = false;

  function emitRaw(obj) {
    if (emitted) return;
    emitted = true;
    if (obj !== null && obj !== undefined) {
      try {
        process.stdout.write(JSON.stringify(obj) + "\n");
      } catch {}
    }
    process.exit(0);
  }

  const dialect = () => HOST_DIALECTS[getEvent().host] || HOST_DIALECTS.antigravity;
  const log = (suffix, tool, target, reason) =>
    logHookBlock({ hook: hookName + suffix, platform: getEvent().host, tool, target, reason });

  function allow() {
    emitRaw(dialect().allow(getEvent()));
  }

  function deny(reason, tool = "", target = "") {
    log("", tool, target, reason);
    emitRaw(dialect().deny(getEvent(), reason));
  }

  // patch: only the changed input keys. Hosts that cannot rewrite get `fallbackDeny` (or a plain allow).
  function rewriteInput(patch, { tool = "", target = "", reason = "", fallbackDeny = "" } = {}) {
    const render = dialect().rewriteInput;
    if (!render) return fallbackDeny ? deny(fallbackDeny, tool, target) : allow();
    log("-overwrite", tool, target, reason);
    emitRaw(render(getEvent(), patch));
  }

  function rewriteOutput(text) {
    const out = dialect().rewriteOutput?.(getEvent(), text);
    return out ? emitRaw(out) : allow();
  }

  function context(text) {
    emitRaw(dialect().context(getEvent(), text));
  }

  return { allow, deny, rewriteInput, rewriteOutput, context, emitRaw };
}

/**
 * Run a hook handler with stdin parsing, exception fail-open, and a hard wall-clock deadline.
 * handler(ev, emitters) — ev is the NormalizedEvent; falling off the end means allow.
 */
export function runHookMain(handler, { mode = "guard", defaultEvent = "pre_tool", hookName = "guard", deadlineMs = DEFAULT_HOOK_DEADLINE_MS } = {}) {
  let ev = normalizeEvent({}, { mode, defaultEvent });
  const emitters = createHookEmitters(() => ev, hookName);

  const timer = setTimeout(() => emitters.allow(), Math.max(500, Number(deadlineMs) || DEFAULT_HOOK_DEADLINE_MS));
  if (typeof timer.unref === "function") timer.unref();

  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    raw += chunk;
  });
  process.stdin.on("error", () => emitters.allow());
  process.stdin.on("end", async () => {
    try {
      ev = normalizeEvent(JSON.parse(raw || "{}"), { mode, defaultEvent });
      await handler(ev, emitters);
    } catch {}
    emitters.allow();
  });
}
