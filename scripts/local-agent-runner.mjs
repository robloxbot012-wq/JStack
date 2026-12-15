import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { getMachineName, httpRequestJson, resolveOllamaEndpoint } from "./runtime-config.mjs";
import { getLocalAiDisabledReason } from "./training-guard.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");
const STATE_DIR = join(ROOT_DIR, "state");
const SLOTS_DIR = join(STATE_DIR, "slots");
const USAGE_LOG_FILE = join(STATE_DIR, "usage.log");
const TELEMETRY_FILE = join(STATE_DIR, "telemetry.jsonl");
const LAST_CALL_FILE = join(STATE_DIR, "last-call.txt");
const CONFIG_PATH = join(ROOT_DIR, "swarm-config.json");

const OLLAMA_PORT = 11434;
const TELEMETRY_PORT = 11435;
const MODEL = "qwen4-35b-a3b:iq4xs";
const MAX_SLOTS = 3;
const SKIP_DIRS = new Set(["node_modules", ".git", "bin", "obj", "dist", ".venv", "venv", "__pycache__"]);

export function loadSwarmConfig() {
  try {
    if (existsSync(CONFIG_PATH)) return JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch {}
  return {
    localAgentsFirst: 3,
    modelLadder: [
      "Claude Opus 5.5 (High)",
      "Gemini 4 Carbon (High)",
      "Gemini 4 Carbon (Medium)",
      "Gemini 4 Neon (High)",
      "Gemini 4 Neon (Medium)",
      "Gemini 4 Hydrogen (High)",
      "Gemini 4 Hydrogen (Medium)",
      "Gemini 4 Hydrogen (Low)",
    ],
    tiersBelowOrchestrator: 1,
    agent: {
      maxSteps: 30,
      maxMinutes: 20,
      commandAllowList: ["dotnet build", "dotnet test", "npm test", "npm run", "node", "python -m pytest", "pytest", "git status", "git diff"],
    },
  };
}

export function inQuietHours() {
  if (process.env.LOCAL_AIDE_IGNORE_QUIET === "1") return false;
  const utc8 = new Date(Date.now() + 8 * 3600 * 1000);
  const hm = utc8.getUTCHours() * 100 + utc8.getUTCMinutes();
  return hm >= 30 && hm < 600;
}

function normSlash(p) {
  return String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
}

export function resolveInsideWorkspace(workspace, targetPath) {
  const wsAbs = resolve(workspace);
  const candidate = isAbsolute(String(targetPath || ""))
    ? resolve(String(targetPath))
    : resolve(wsAbs, String(targetPath || "."));
  const rel = relative(wsAbs, candidate);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Path "${targetPath}" escapes workspace "${wsAbs}"`);
  }
  return candidate;
}

function globToRegex(glob) {
  const g = normSlash(glob).replace(/^\.\//, "");
  let re = "^";
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === "*" && g[i + 1] === "*") {
      if (g[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      re += "[^/]*";
    } else if (ch === "?") {
      re += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += "\\" + ch;
    } else {
      re += ch;
    }
  }
  re += "$";
  return new RegExp(re, "i");
}

export function isPathOwned(workspace, absPath, owns) {
  if (!Array.isArray(owns) || owns.length === 0) return false;
  const wsAbs = resolve(workspace);
  const rel = normSlash(relative(wsAbs, absPath));
  const absNorm = normSlash(absPath);
  for (const rawPattern of owns) {
    const pat = String(rawPattern || "").trim();
    if (!pat) continue;
    const patNorm = normSlash(pat);
    if (isAbsolute(pat)) {
      if (absNorm.toLowerCase() === patNorm.toLowerCase() || absNorm.toLowerCase().startsWith(patNorm.toLowerCase() + "/")) {
        return true;
      }
      const patRel = normSlash(relative(wsAbs, resolve(pat)));
      if (!patRel.startsWith("..") && globToRegex(patRel).test(rel)) return true;
    } else {
      const clean = patNorm.replace(/^\.\//, "");
      if (rel.toLowerCase() === clean.toLowerCase() || rel.toLowerCase().startsWith(clean.toLowerCase() + "/")) {
        return true;
      }
      if (globToRegex(clean).test(rel)) return true;
    }
  }
  return false;
}

const FORBIDDEN_CMD_RE = /[;&|><`\r\n]|\$\(|(^|\s)(rm|del|erase|rmdir|rd|remove-item|curl|wget|invoke-webrequest|iwr|irm|ssh|scp|powershell|pwsh|cmd)(\s|$)/i;

export function validateCommand(command, allowList) {
  const cmd = String(command || "").trim();
  if (!cmd) return { ok: false, reason: "Empty command" };
  if (FORBIDDEN_CMD_RE.test(cmd)) {
    return { ok: false, reason: "Command contains forbidden operator or blocked executable" };
  }
  const lower = cmd.toLowerCase();
  const allowed = (allowList || []).some((prefix) => {
    const p = String(prefix || "").trim().toLowerCase();
    return p && (lower === p || lower.startsWith(p + " "));
  });
  if (!allowed) {
    return { ok: false, reason: `Command not in allow-list: [${(allowList || []).join(", ")}]` };
  }
  return { ok: true };
}

function splitArgs(cmd) {
  const out = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) {
      if (c === quote) quote = null;
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (/\s/.test(c)) {
      if (cur) { out.push(cur); cur = ""; }
    } else {
      cur += c;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function executeTool(toolName, args, ctx) {
  const { workspace, owns, allowList, filesChanged } = ctx;
  if (toolName === "list_dir") {
    const dir = resolveInsideWorkspace(workspace, args?.path || ".");
    if (!existsSync(dir)) return `Error: directory not found: ${dir}`;
    const entries = readdirSync(dir, { withFileTypes: true })
      .filter((e) => !SKIP_DIRS.has(e.name))
      .slice(0, 200)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    return entries.length ? entries.join("\n") : "(empty directory)";
  }

  if (toolName === "read_file") {
    const filePath = resolveInsideWorkspace(workspace, args?.path);
    if (!existsSync(filePath)) return `Error: file not found: ${args?.path}`;
    const st = statSync(filePath);
    if (!st.isFile()) return `Error: not a file: ${args?.path}`;
    if (st.size > 2 * 1024 * 1024) return `Error: file too large (>2MB): ${args?.path}`;
    const allLines = readFileSync(filePath, "utf8").split(/\r?\n/);
    const start = Math.max(1, Number(args?.startLine || 1));
    const end = Math.min(allLines.length, Number(args?.endLine || Math.min(allLines.length, start + 299)));
    const cappedEnd = Math.min(end, start + 299);
    const out = [`File: ${relative(workspace, filePath)} (showing L${start}-L${cappedEnd} of ${allLines.length})`];
    for (let i = start; i <= cappedEnd; i++) {
      out.push(`L${i}: ${allLines[i - 1]}`);
    }
    return out.join("\n");
  }

  if (toolName === "search") {
    const dir = resolveInsideWorkspace(workspace, args?.dir || ".");
    const pattern = String(args?.pattern || "").trim();
    if (!pattern) return "Error: empty search pattern";
    const rg = spawnSync("rg", ["-n", "--max-count", "100", "--no-heading", "--fixed-strings", pattern, dir], {
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true,
    });
    if (!rg.error) {
      const txt = (rg.stdout || "").trim();
      return txt ? txt.split(/\r?\n/).slice(0, 100).join("\n") : "(no matches)";
    }
    // Pure JS fallback
    const hits = [];
    const queue = [dir];
    while (queue.length && hits.length < 100) {
      const cur = queue.shift();
      let ents = [];
      try { ents = readdirSync(cur, { withFileTypes: true }); } catch { continue; }
      for (const e of ents) {
        if (hits.length >= 100) break;
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(e.name)) queue.push(join(cur, e.name));
        } else if (e.isFile()) {
          const fp = join(cur, e.name);
          try {
            if (statSync(fp).size > 512 * 1024) continue;
            const ls = readFileSync(fp, "utf8").split(/\r?\n/);
            for (let i = 0; i < ls.length && hits.length < 100; i++) {
              if (ls[i].includes(pattern)) hits.push(`${relative(workspace, fp)}:${i + 1}:${ls[i].slice(0, 160)}`);
            }
          } catch {}
        }
      }
    }
    return hits.length ? hits.join("\n") : "(no matches)";
  }

  if (toolName === "write_file") {
    const filePath = resolveInsideWorkspace(workspace, args?.path);
    if (!isPathOwned(workspace, filePath, owns)) {
      return `Error: write refused — "${args?.path}" is outside owns [${owns.join(", ")}]`;
    }
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, String(args?.content ?? ""), "utf8");
    const rel = normSlash(relative(workspace, filePath));
    if (!filesChanged.includes(rel)) filesChanged.push(rel);
    return `Wrote ${rel} (${Buffer.byteLength(String(args?.content ?? ""), "utf8")} bytes)`;
  }

  if (toolName === "edit_file") {
    const filePath = resolveInsideWorkspace(workspace, args?.path);
    if (!isPathOwned(workspace, filePath, owns)) {
      return `Error: edit refused — "${args?.path}" is outside owns [${owns.join(", ")}]`;
    }
    if (!existsSync(filePath)) return `Error: file not found: ${args?.path}`;
    const target = String(args?.target ?? "");
    const replacement = String(args?.replacement ?? "");
    if (!target) return "Error: empty target string";
    const cur = readFileSync(filePath, "utf8");
    if (!cur.includes(target)) return `Error: target text not found in ${args?.path}`;
    const updated = cur.split(target).join(replacement);
    writeFileSync(filePath, updated, "utf8");
    const rel = normSlash(relative(workspace, filePath));
    if (!filesChanged.includes(rel)) filesChanged.push(rel);
    return `Edited ${rel}`;
  }

  if (toolName === "run_command") {
    const check = validateCommand(args?.command, allowList);
    if (!check.ok) return `Error: command refused — ${check.reason}`;
    const parts = splitArgs(String(args.command));
    const exe = parts[0];
    const cmdArgs = parts.slice(1);
    const res = spawnSync(exe, cmdArgs, {
      cwd: resolve(workspace),
      encoding: "utf8",
      timeout: 5 * 60 * 1000,
      windowsHide: true,
      shell: false,
    });
    if (res.error) return `Error running "${exe}": ${res.error.message}`;
    const combined = `${res.stdout || ""}${res.stderr ? "\n" + res.stderr : ""}`.trim();
    const trimmed = combined.length > 8000 ? combined.slice(0, 8000) + "\n...(truncated)" : combined;
    return `exit=${res.status ?? 0}\n${trimmed || "(no output)"}`;
  }

  if (toolName === "finish") {
    return `__FINISH__:${String(args?.summary || "Completed.")}`;
  }

  return `Error: unknown tool "${toolName}"`;
}

const TOOL_DEFS = [
  {
    type: "function",
    function: {
      name: "list_dir",
      description: "List files and subdirectories inside the workspace.",
      parameters: { type: "object", properties: { path: { type: "string", description: "Relative path inside workspace (default '.')." } } },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read up to 300 lines of a file inside the workspace with line numbers.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          startLine: { type: "integer" },
          endLine: { type: "integer" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search",
      description: "Search for literal text inside the workspace (max 100 matches).",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          dir: { type: "string" },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or overwrite a file inside your assigned owns paths.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description: "Replace an exact target string inside a file within your assigned owns paths.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          target: { type: "string" },
          replacement: { type: "string" },
        },
        required: ["path", "target", "replacement"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description: "Run an allow-listed build/test/inspect command inside the workspace.",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "finish",
      description: "Finish the task and report a concise summary of what you did and verified.",
      parameters: {
        type: "object",
        properties: { summary: { type: "string" } },
        required: ["summary"],
      },
    },
  },
];

function checkPort(host, port, timeoutMs = 400) {
  return new Promise((res) => {
    const sock = new net.Socket();
    let done = false;
    const end = (ok) => { if (!done) { done = true; sock.destroy(); res(ok); } };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => end(true));
    sock.once("timeout", () => end(false));
    sock.once("error", () => end(false));
    sock.connect(port, host);
  });
}

async function resolveOllamaHost() {
  return resolveOllamaEndpoint();
}

function postTelemetry(endpoint, path, obj) {
  if (!endpoint?.monitorBaseUrl) return;
  httpRequestJson(`${endpoint.monitorBaseUrl}${path}`, {
    method: "POST",
    headers: endpoint.headers || {},
    body: obj,
    timeoutMs: 1500,
  }).catch(() => {});
}

function isPidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function acquireSlot(deadlineMs) {
  mkdirSync(SLOTS_DIR, { recursive: true });
  const host = getMachineName();
  while (Date.now() < deadlineMs) {
    for (let idx = 1; idx <= MAX_SLOTS; idx++) {
      const slotPath = join(SLOTS_DIR, `slot-${idx}.lock`);
      if (existsSync(slotPath)) {
        try {
          const st = statSync(slotPath);
          const ageMin = (Date.now() - st.mtimeMs) / 60000;
          let stale = ageMin > 95;
          if (!stale) {
            const txt = readFileSync(slotPath, "utf8");
            const m = txt.match(/^([^:]+):(\d+)/);
            if (m && m[1].toLowerCase() === host.toLowerCase() && !isPidAlive(Number(m[2]))) stale = true;
          }
          if (stale) unlinkSync(slotPath);
        } catch {}
      }
      try {
        const fd = openSync(slotPath, "wx");
        writeSync(fd, `${host}:${process.pid}\n`);
        closeSync(fd);
        return { slotPath, slotNum: idx };
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return null;
}

function releaseSlot(slotPath) {
  if (!slotPath) return;
  try { unlinkSync(slotPath); } catch {}
}

function callOllamaChat(endpoint, messages, onTick) {
  return new Promise((resolvePromise, reject) => {
    const parsed = new URL(`${endpoint.ollamaBaseUrl}/api/chat`);
    const mod = parsed.protocol === "https:" ? https : http;
    const body = JSON.stringify({
      model: MODEL,
      messages,
      tools: TOOL_DEFS,
      stream: true,
      think: false,
      options: { temperature: 0 },
    });
    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: "POST",
        timeout: 300000,
        headers: {
          ...(endpoint.headers || {}),
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(body, "utf8"),
        },
      },
      (res) => {
        res.setEncoding("utf8");
        let rawErr = "";
        let buf = "";
        let content = "";
        const toolCalls = [];
        let promptEvalCount = 0;
        let evalCount = 0;
        let evalDuration = 0;
        let tokChunks = 0;
        let firstTokMs = -1;
        let lastTickMs = 0;
        let prevTickChunks = 0;
        const startMs = Date.now();

        const processLine = (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          let chunk;
          try { chunk = JSON.parse(trimmed); } catch { return; }
          const m = chunk?.message;
          if (m) {
            let hasTok = false;
            if (typeof m.content === "string" && m.content.length > 0) {
              content += m.content;
              hasTok = true;
            } else if (typeof m.thinking === "string" && m.thinking.length > 0) {
              hasTok = true;
            }
            if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
              for (const tc of m.tool_calls) toolCalls.push(tc);
              hasTok = true;
            }
            if (hasTok) {
              const now = Date.now();
              if (firstTokMs < 0) {
                firstTokMs = now;
                lastTickMs = now;
              }
              tokChunks++;
            }
          }
          const now = Date.now();
          if (onTick && firstTokMs >= 0 && now - lastTickMs >= 500 && tokChunks > prevTickChunks) {
            const dtSec = (now - lastTickMs) / 1000;
            const delta = tokChunks - prevTickChunks;
            const liveTps = (delta >= 3 && dtSec >= 0.25)
              ? Math.round((delta / dtSec) * 10) / 10
              : Math.round((tokChunks / Math.max(0.1, (now - firstTokMs) / 1000)) * 10) / 10;
            lastTickMs = now;
            prevTickChunks = tokChunks;
            try { onTick(liveTps); } catch {}
          }
          if (chunk?.done === true) {
            if (chunk.prompt_eval_count) promptEvalCount = Number(chunk.prompt_eval_count);
            if (chunk.eval_count) evalCount = Number(chunk.eval_count);
            if (chunk.eval_duration) evalDuration = Number(chunk.eval_duration);
          }
        };

        res.on("data", (chunk) => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            rawErr += chunk;
            return;
          }
          buf += chunk;
          let nl;
          while ((nl = buf.indexOf("\n")) >= 0) {
            processLine(buf.slice(0, nl));
            buf = buf.slice(nl + 1);
          }
        });
        res.on("end", () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`Ollama HTTP ${res.statusCode}: ${rawErr.slice(0, 240)}`));
          }
          if (buf.trim()) processLine(buf);
          resolvePromise({
            message: {
              role: "assistant",
              content,
              ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
            },
            prompt_eval_count: promptEvalCount,
            eval_count: evalCount,
            eval_duration: evalDuration,
            elapsed_ms: Date.now() - startMs,
          });
        });
      }
    );
    req.on("timeout", () => { req.destroy(); reject(new Error("Ollama request timed out")); });
    req.on("error", reject);
    req.write(body, "utf8");
    req.end();
  });
}

function saveState(jobFile, state) {
  state.updatedAt = new Date().toISOString();
  writeFileSync(jobFile, JSON.stringify(state, null, 2), "utf8");
}

function recordTelemetryFinish(endpoint, state, totalPromptTok, totalCompTok, lastTps, durationMs) {
  const now = new Date().toISOString();
  const srcHost = getMachineName();
  const targetHost = endpoint?.host || "offline";
  const rec = {
    ts: now,
    jobId: state.jobId,
    slot: state.slot || 0,
    sourceHost: srcHost,
    targetHost,
    model: MODEL,
    mode: "local-agent",
    summary: `${state.label}: ${state.summary || state.error || state.lastAction || "finished"}`.slice(0, 90),
    promptTokens: totalPromptTok,
    completionTokens: totalCompTok,
    tokensPerSec: lastTps,
    durationMs,
    cacheHit: false,
    status: state.status,
  };
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    appendFileSync(TELEMETRY_FILE, JSON.stringify(rec) + "\n", "utf8");
    appendFileSync(USAGE_LOG_FILE, `${now}\t${srcHost}\t${targetHost}\tlocal-agent\t${totalPromptTok * 4}\t${totalCompTok * 4}\n`, "utf8");
    writeFileSync(LAST_CALL_FILE, now, "utf8");
    writeFileSync(join(STATE_DIR, "last-llm-call.txt"), now, "utf8");
  } catch {}
  postTelemetry(endpoint, "/ingest/finish", rec);
}

export async function runAgentJob(jobFile) {
  const state = JSON.parse(readFileSync(jobFile, "utf8"));
  const cfg = loadSwarmConfig();
  const maxSteps = Math.max(1, Number(state.maxSteps || cfg.agent?.maxSteps || 30));
  const maxMinutes = Math.max(1, Number(state.maxMinutes || cfg.agent?.maxMinutes || 20));
  const allowList = Array.isArray(cfg.agent?.commandAllowList) ? cfg.agent.commandAllowList : [];
  const startMs = Date.now();
  const deadlineMs = startMs + maxMinutes * 60 * 1000;

  state.status = "running";
  state.step = 0;
  state.maxSteps = maxSteps;
  state.filesChanged = state.filesChanged || [];
  state.lastAction = "starting";
  saveState(jobFile, state);

  const disabledReason = await getLocalAiDisabledReason();
  if (disabledReason) {
    state.status = "error";
    state.error = `Local AI disabled (${disabledReason}) — cannot run during training or quiet hours`;
    saveState(jobFile, state);
    return state;
  }

  const host = await resolveOllamaHost();
  if (!host) {
    state.status = "error";
    state.error = "ServerPC Ollama (11434) unreachable";
    saveState(jobFile, state);
    return state;
  }

  const slot = await acquireSlot(deadlineMs);
  if (!slot) {
    state.status = "error";
    state.error = "Timed out waiting for one of the 3 local qwen4 slots";
    saveState(jobFile, state);
    return state;
  }
  state.slot = slot.slotNum;
  saveState(jobFile, state);

  postTelemetry(host, "/ingest/start", {
    ts: new Date().toISOString(),
    jobId: state.jobId,
    slot: slot.slotNum,
    sourceHost: getMachineName(),
    targetHost: host.host,
    model: MODEL,
    mode: "local-agent",
    summary: `${state.label}: step 0/${maxSteps} — ${String(state.prompt || "").split(/\r?\n/)[0].slice(0, 60)}`,
    status: "running",
  });

  const owns = Array.isArray(state.owns) ? state.owns : [];
  const messages = [
    {
      role: "system",
      content: [
        `You are local agent "${state.label}" running on qwen4.`,
        `Workspace root: ${resolve(state.workspace)}`,
        `Owned paths you may write/edit: ${owns.length ? owns.join(", ") : "(read-only — no write paths owned)"}`,
        `Allowed run_command prefixes: ${allowList.join(", ")}`,
        `Rules: You are built to handle long, tedious, multi-file tasks thoroughly with 0 cloud tokens. Inspect files using tools, make complete edits ONLY to owned paths, verify with an allowed run_command when appropriate, never repeat a blocked or empty tool call more than twice, and call finish(summary) as soon as the task is complete.`,
      ].join("\n"),
    },
    { role: "user", content: String(state.prompt || "") },
  ];

  let totalPromptTok = 0;
  let totalCompTok = 0;
  let lastTps = 0;
  let lastFailSig = "";
  let repeatFailCount = 0;
  const ctx = { workspace: state.workspace, owns, allowList, filesChanged: state.filesChanged };

  try {
    for (let step = 1; step <= maxSteps; step++) {
      const midDisabled = await getLocalAiDisabledReason();
      if (midDisabled) {
        state.status = "error";
        state.error = `Yielded GPU: ${midDisabled}`;
        break;
      }
      if (Date.now() >= deadlineMs) {
        state.status = "error";
        state.error = `Exceeded ${maxMinutes}m time limit at step ${step - 1}`;
        break;
      }
      state.step = step;
      state.lastAction = `step ${step}/${maxSteps}: generating`;
      saveState(jobFile, state);
      const srcHost = getMachineName();
      postTelemetry(host, "/ingest/tick", {
        jobId: state.jobId,
        slot: slot.slotNum,
        sourceHost: srcHost,
        mode: "local-agent",
        tokensPerSec: lastTps,
        summary: `${state.label}: ${state.lastAction}`,
      });

      const resp = await callOllamaChat(host, messages, (liveTps) => {
        state.tokensPerSec = liveTps;
        postTelemetry(host, "/ingest/tick", {
          jobId: state.jobId,
          slot: slot.slotNum,
          sourceHost: srcHost,
          mode: "local-agent",
          tokensPerSec: liveTps,
          summary: `${state.label}: ${state.lastAction}`,
        });
      });
      const pTok = Number(resp.prompt_eval_count || 0);
      const cTok = Number(resp.eval_count || 0);
      totalPromptTok += pTok;
      totalCompTok += cTok;
      if (Number(resp.eval_duration || 0) > 0 && cTok > 0) {
        lastTps = Math.round((cTok / (Number(resp.eval_duration) / 1e9)) * 10) / 10;
      }
      state.tokensPerSec = lastTps;

      const msg = resp.message || {};
      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      messages.push({
        role: "assistant",
        content: String(msg.content || ""),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      });

      if (toolCalls.length === 0) {
        state.status = "done";
        state.summary = String(msg.content || "Completed without explicit finish() call.").trim().slice(0, 1200);
        state.lastAction = `step ${step}/${maxSteps}: completed`;
        break;
      }

      let finished = false;
      for (const tc of toolCalls) {
        const fnName = tc?.function?.name || "";
        let fnArgs = tc?.function?.arguments ?? {};
        if (typeof fnArgs === "string") {
          try { fnArgs = JSON.parse(fnArgs); } catch { fnArgs = {}; }
        }
        const targetHint = fnArgs?.path || fnArgs?.command || fnArgs?.pattern || "";
        state.lastAction = `step ${step}/${maxSteps}: ${fnName}${targetHint ? " " + String(targetHint).slice(0, 40) : ""}`;
        saveState(jobFile, state);
        postTelemetry(host, "/ingest/tick", {
          jobId: state.jobId,
          slot: slot.slotNum,
          sourceHost: srcHost,
          mode: "local-agent",
          tokensPerSec: 0,
          summary: `${state.label}: ${state.lastAction}`,
        });

        let result;
        try {
          result = executeTool(fnName, fnArgs, ctx);
        } catch (err) {
          result = `Error: ${err.message}`;
        }

        if (typeof result === "string" && result.startsWith("__FINISH__:")) {
          state.status = "done";
          state.summary = result.slice("__FINISH__:".length).trim();
          state.lastAction = `step ${step}/${maxSteps}: finished`;
          finished = true;
          break;
        }

        let toolOut = String(result);
        const isEmptyOrErr =
          /^(Error:|Disallowed|Command not allowed|No matches|\(no matches\)|\[\])/i.test(toolOut.trim()) ||
          toolOut.trim().length === 0;
        const failSig = `${fnName}:${JSON.stringify(fnArgs).slice(0, 120)}`;
        if (isEmptyOrErr) {
          repeatFailCount = failSig === lastFailSig ? repeatFailCount + 1 : repeatFailCount + 1;
          lastFailSig = failSig;
          if (repeatFailCount >= 3) {
            toolOut +=
              "\n\n[LOOP-BREAKER] Multiple consecutive tool calls failed, were disallowed, or returned empty results. STOP retrying this lookup/command. Proceed directly with editing your owned files using the information you have, or call finish(summary) immediately if your file changes are already complete.";
            repeatFailCount = 0;
          }
        } else {
          repeatFailCount = 0;
          lastFailSig = "";
        }

        messages.push({ role: "tool", content: toolOut });
      }
      if (finished) break;

      if (step === maxSteps) {
        state.status = "error";
        state.error = `Reached maxSteps (${maxSteps}) without calling finish()`;
      }
    }
  } catch (err) {
    state.status = "error";
    state.error = err?.message || String(err);
  } finally {
    releaseSlot(slot.slotPath);
    state.durationMs = Date.now() - startMs;
    saveState(jobFile, state);
    recordTelemetryFinish(host, state, totalPromptTok, totalCompTok, lastTps, state.durationMs);
  }
  return state;
}

// CLI entrypoint
const isDirect = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirect) {
  const idx = process.argv.indexOf("--job-file");
  const jobFile = idx >= 0 ? process.argv[idx + 1] : "";
  if (!jobFile || !existsSync(jobFile)) {
    process.stderr.write("Usage: node local-agent-runner.mjs --job-file <path>\n");
    process.exit(2);
  }
  runAgentJob(jobFile)
    .then(() => process.exit(0))
    .catch((err) => {
      process.stderr.write((err?.message || String(err)) + "\n");
      process.exit(1);
    });
}
