import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { runLocalAide } from "./local-aide-client.mjs";
import { getMachineName, httpRequestJson, resolveMonitorEndpoint } from "./runtime-config.mjs";
import { getLocalAiDisabledReason } from "./training-guard.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");
const SCRIPT_PATH = join(ROOT_DIR, "local-aide.ps1");
const STATE_DIR = join(ROOT_DIR, "state");
const LAST_CALL_FILE = join(STATE_DIR, "last-call.txt");
const LAST_SWARM_FILE = join(STATE_DIR, "last-swarm.txt");
const LAST_AGENTS_FILE = join(STATE_DIR, "last-agents.txt");
const AGENTS_DIR = join(STATE_DIR, "agents");
const RUNNER_SCRIPT = join(__dirname, "local-agent-runner.mjs");
const CONFIG_PATH = join(ROOT_DIR, "swarm-config.json");
const USAGE_LOG_FILE = join(STATE_DIR, "usage.log");
const TELEMETRY_FILE = join(STATE_DIR, "telemetry.jsonl");
const MAX_SKELETON_BYTES = 2 * 1024 * 1024;

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", ".next", ".venv", "venv",
  "__pycache__", "target", "bin", "obj", ".idea", ".vscode", ".cursor", "coverage"
]);

const CODE_EXTS = new Set([
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".ps1", ".psm1",
  ".go", ".rs", ".cs", ".java", ".kt", ".cpp", ".c", ".h", ".hpp", ".md"
]);

const SYMBOL_REGEXES = [
  /^\s*(export\s+)?(async\s+)?function\s+([A-Za-z0-9_$]+)\s*\([^)]*\)/,
  /^\s*(export\s+)?(default\s+)?(abstract\s+)?(class|interface|type|enum|struct|trait)\s+([A-Za-z0-9_$]+)/,
  /^\s*(export\s+)?const\s+([A-Za-z0-9_$]+)\s*(?::[^=]+)?=\s*(async\s+)?(\([^)]*\)|[A-Za-z0-9_$]+)(?:\s*:\s*[^=>{]+)?\s*=>/,
  /^\s*(async\s+)?def\s+([A-Za-z0-9_]+)\s*\([^)]*\)/,
  /^\s*function\s+([A-Za-z0-9_-]+)\s*(\([^)]*\))?/,
  /^\s*param\s*\(/i,
  /^\s*(pub\s+)?(async\s+)?fn\s+([A-Za-z0-9_]+)/,
  /^\s*func\s+(\([^)]+\)\s*)?([A-Za-z0-9_]+)\s*\(/,
  /^\s*(public|private|protected|internal)\s+(static\s+)?(async\s+)?[A-Za-z0-9_<>\[\]]+\s+([A-Za-z0-9_]+)\s*\(/,
  /^\s*#{1,3}\s+.+/,
];

function postTelemetryHost(host, body, onFail) {
  try {
    const req = http.request(
      {
        hostname: host,
        port: 11435,
        path: "/ingest/finish",
        method: "POST",
        timeout: 300,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(body, "utf8"),
        },
      },
      (res) => { res.resume(); }
    );
    req.on("timeout", () => { req.destroy(); if (onFail) onFail(); });
    req.on("error", () => { if (onFail) onFail(); });
    req.write(body, "utf8");
    req.end();
  } catch {
    if (onFail) onFail();
  }
}

function countBpeTokens(text) {
  if (!text) return 0;
  const parts = String(text).match(/[A-Za-z]+|\d{1,3}|[^\sA-Za-z0-9]|\r?\n/g);
  return parts ? parts.length : 0;
}

function recordLocalTool(mode, savedTokens, durationMs, inBytes, outBytes, summary = "") {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(LAST_CALL_FILE, now, "utf8");
    const host = getMachineName();
    const line = `${now}\t${host}\tin-process\t${mode}\t${inBytes}\t${outBytes}\n`;
    appendFileSync(USAGE_LOG_FILE, line, "utf8");
    const rec = {
      ts: now,
      jobId: Math.random().toString(16).slice(2, 14),
      slot: 0,
      sourceHost: host,
      targetHost: "in-process",
      model: "zero-llm-parser",
      mode,
      summary: (summary || `${mode} scan`).slice(0, 90),
      promptTokens: Math.max(0, savedTokens),
      completionTokens: 0,
      tokensPerSec: 0,
      durationMs: Math.max(1, Math.round(durationMs)),
      cacheHit: false,
      status: "done",
    };
    const body = JSON.stringify(rec);
    appendFileSync(TELEMETRY_FILE, body + "\n", "utf8");
    resolveMonitorEndpoint()
      .then((ep) => {
        if (ep?.baseUrl) {
          return httpRequestJson(`${ep.baseUrl}/ingest/finish`, {
            method: "POST",
            headers: ep.headers || {},
            body: rec,
            timeoutMs: 1000,
          });
        }
      })
      .catch(() => {});
  } catch {}
}

function defaultWorkspace() {
  return process.env.WORKSPACE_FOLDER || process.env.CURSOR_WORKSPACE || process.cwd();
}

function loadSwarmConfig() {
  const candidates = [CONFIG_PATH];
  const home = process.env.USERPROFILE || process.env.HOME || "";
  if (home) candidates.push(join(home, "local-aide", "swarm-config.json"));
  for (const p of candidates) {
    try {
      if (existsSync(p)) return JSON.parse(readFileSync(p, "utf8"));
    } catch {}
  }
  return { localAgentsFirst: 4, agent: { maxSteps: 60, maxMinutes: 30 } };
}

function normalizeMaxSteps(requested, fallback = 60) {
  const def = Number.isFinite(Number(fallback)) && Number(fallback) > 0 ? Math.round(Number(fallback)) : 60;
  const raw = Number(requested);
  const chosen = Number.isFinite(raw) && raw > 0 ? Math.round(raw) : def;
  return Math.min(100, Math.max(1, chosen));
}

function formatAgentStatus(st) {
  if (!st || st.status === "not_found" || st.status === "read_error") return st;
  const out = {
    jobId: st.jobId,
    label: st.label,
    name: st.name,
    status: st.status,
    step: st.step,
    maxSteps: st.maxSteps,
    lastAction: st.lastAction,
    filesChanged: st.filesChanged || [],
    tokensPerSec: st.tokensPerSec || 0,
    summary: st.summary || "",
    error: st.error || "",
  };
  if (st.lastToolError) out.lastToolError = st.lastToolError;
  if (Array.isArray(st.recentActions) && st.recentActions.length > 0) {
    out.recentActions = st.recentActions.slice(-6);
  }
  return out;
}

function extractSkeleton(filePath, maxLines = 120) {
  if (!existsSync(filePath)) return `=== ${filePath} (not found) ===`;
  const st = statSync(filePath);
  if (!st.isFile()) return `=== ${filePath} (not a file) ===`;
  if (st.size > MAX_SKELETON_BYTES) return `=== ${filePath} (skipped: ${(st.size / 1048576).toFixed(1)}MB > 2MB) ===`;
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
  const out = [`=== SKELETON: ${filePath} (${lines.length} lines) ===`];
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (SYMBOL_REGEXES.some((re) => re.test(line))) {
      out.push(`L${i + 1}: ${line.trimEnd().slice(0, 140)}`);
      count++;
      if (count >= maxLines) {
        out.push(`... (truncated at ${maxLines} symbols)`);
        break;
      }
    }
  }
  if (count === 0) {
    out.push(`(no top-level symbols matched; preview first 15 lines)`);
    for (let i = 0; i < Math.min(15, lines.length); i++) {
      out.push(`L${i + 1}: ${lines[i].trimEnd().slice(0, 140)}`);
    }
  }
  return out.join("\n");
}

function buildRepoMap(rootDir, maxFiles = 80) {
  if (!existsSync(rootDir)) return `Directory not found: ${rootDir}`;
  const files = [];
  const queue = [rootDir];
  while (queue.length > 0 && files.length < maxFiles) {
    const dir = queue.shift();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (files.length >= maxFiles) break;
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) queue.push(join(dir, ent.name));
      } else if (ent.isFile()) {
        const ext = extname(ent.name).toLowerCase();
        if (CODE_EXTS.has(ext)) files.push(join(dir, ent.name));
      }
    }
  }
  const blocks = [`=== REPOMAP: ${rootDir} (${files.length} files) ===`];
  for (const f of files) {
    try {
      const st = statSync(f);
      if (st.size > 512 * 1024) continue;
      const lines = readFileSync(f, "utf8").split(/\r?\n/);
      const syms = [];
      for (let i = 0; i < lines.length && syms.length < 12; i++) {
        const l = lines[i];
        if (SYMBOL_REGEXES.some((re) => re.test(l))) {
          syms.push(`L${i + 1}:${l.trim().slice(0, 80)}`);
        }
      }
      const rel = relative(rootDir, f) || f;
      blocks.push(`${rel} (${lines.length}L)${syms.length ? " -> " + syms.join(" | ") : ""}`);
    } catch {}
  }
  return blocks.join("\n");
}

function stripOuterCodeFence(rawText) {
  const s = String(rawText || "").trim();
  const m = s.match(/^```[a-zA-Z0-9_+-]*\r?\n([\s\S]*?)\r?\n```\s*$/);
  return m ? m[1] : s;
}

function parseJsonObjectLoose(rawText) {
  const cleaned = stripOuterCodeFence(rawText);
  try {
    return JSON.parse(cleaned);
  } catch {}
  const first = cleaned.indexOf("{");
  const last = cleaned.lastIndexOf("}");
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(cleaned.slice(first, last + 1));
    } catch {}
  }
  return null;
}

function buildCompactDiffSummary(beforeText, afterText, maxLines = 24) {
  const oldLines = beforeText.split(/\r?\n/);
  const newLines = afterText.split(/\r?\n/);
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= prefix && newEnd >= prefix && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd--;
    newEnd--;
  }
  const removed = oldLines.slice(prefix, oldEnd + 1);
  const added = newLines.slice(prefix, newEnd + 1);
  const preview = [];
  for (const l of removed.slice(0, Math.floor(maxLines / 2))) preview.push(`- ${l}`);
  for (const l of added.slice(0, Math.floor(maxLines / 2))) preview.push(`+ ${l}`);
  const more = removed.length + added.length - preview.length;
  if (more > 0) preview.push(`... (${more} more changed line(s))`);
  return {
    addedCount: added.length,
    removedCount: removed.length,
    startLine: prefix + 1,
    preview: preview.join("\n"),
  };
}

function touchLocalSessionFiles(includeLlm = true) {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(LAST_CALL_FILE, now, "utf8");
    if (includeLlm) writeFileSync(join(STATE_DIR, "last-llm-call.txt"), now, "utf8");
  } catch {}
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function runPsJson(payloadObj) {
  return runLocalAide(payloadObj);
}

const TOOLS = [
  {
    name: "local_aide",
    description:
      "MANDATORY token-saver: Route bulk file reading (via files[]), code drafting, unit tests, refactoring diffs, summarize, reword, classify, extract, translate, name, outline, list, shorten, and status sentences to ServerPC qwen4-35b-a3b:iq4xs.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The task/prompt to send to qwen4-35b-a3b:iq4xs." },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Optional file paths to read locally on disk without loading them into cloud context.",
        },
        systemPrompt: { type: "string", description: "Optional system prompt for the local model." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "local_skeleton",
    description:
      "Instant zero-LLM structural outline: Returns imports, classes, functions, headings, and exact line numbers for files (3x-10x smaller than full reads). Use before surgical narrow-range read_file edits.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        files: { type: "array", items: { type: "string" }, description: "File paths to outline." },
        maxLines: { type: "number", description: "Max symbols per file (default 120)." },
      },
      required: ["files"],
    },
  },
  {
    name: "local_repomap",
    description:
      "Instant zero-LLM repository symbol map: Lists source files and top-level symbols in a directory so the cloud model navigates directly to target files without exploratory search/read loops.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        dir: { type: "string", description: "Directory path to map." },
        maxFiles: { type: "number", description: "Maximum files to include (default 80)." },
      },
      required: ["dir"],
    },
  },
  {
    name: "local_search",
    description:
      "Zero-cloud-token codebase search: Runs rg/Select-String locally in searchDir for pattern and summarizes matches via qwen4-35b-a3b:iq4xs.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        searchDir: { type: "string", description: "Directory to search." },
        pattern: { type: "string", description: "Regex or text pattern to search for." },
        prompt: { type: "string", description: "What to extract or summarize from the matches." },
      },
      required: ["searchDir", "pattern", "prompt"],
    },
  },
  {
    name: "local_diff",
    description:
      "Zero-cloud-token git diff review: Runs git diff locally in repoDir and summarizes/reviews via qwen4-35b-a3b:iq4xs.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        repoDir: { type: "string", description: "Git repository directory." },
        staged: { type: "boolean", description: "If true, inspect staged changes (--staged)." },
        prompt: { type: "string", description: "Optional review/commit-message instructions." },
      },
    },
  },
  {
    name: "local_git",
    description:
      "MANDATORY zero-cloud-token git commit/push handler: Stages changes, uses qwen4-35b-a3b:iq4xs to draft a concise commit message from the staged diff, commits, and pushes to GitHub/remote.",
    inputSchema: {
      type: "object",
      properties: {
        repoDir: { type: "string", description: "Git repository directory (defaults to workspace)." },
        action: {
          type: "string",
          enum: ["commit_and_push", "commit", "push", "status"],
          description: "Git operation to perform (default: commit_and_push).",
        },
        message: { type: "string", description: "Optional explicit commit message; if omitted, qwen4 drafts one from the staged diff." },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Optional specific file paths to stage (defaults to all changes via git add -A).",
        },
        remote: { type: "string", description: "Git remote name (default: origin)." },
        branch: { type: "string", description: "Git branch/refspec to push (default: HEAD)." },
      },
    },
  },
  {
    name: "local_run_triage",
    description:
      "Zero-cloud-token build/test triage: Runs a command locally in cwd and has qwen4-35b-a3b:iq4xs triage long output or errors.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "PowerShell command to execute locally." },
        cwd: { type: "string", description: "Working directory." },
        prompt: { type: "string", description: "Optional triage instructions." },
      },
      required: ["command"],
    },
  },
  {
    name: "local_compact",
    description:
      "Context compactor: Uses qwen4-35b-a3b:iq4xs to compress long text, logs, or /swarm worker handoffs into a dense <=200-token summary.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Long context or handoff text to compact." },
        goal: { type: "string", description: "What facts/decisions must be preserved." },
      },
      required: ["text"],
    },
  },
  {
    name: "local_swarm",
    description:
      "Quick one-shot parallel prompts: Runs up to 4 parallel qwen4-35b-a3b:iq4xs text prompts on ServerPC (no file/command tools). For real /swarm subagents that read/edit files and unlock cloud workers, use local_agent_start instead.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          description: "List of worker tasks (runs up to 4 concurrently on qwen4-35b-a3b:iq4xs).",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Worker role/name." },
              prompt: { type: "string", description: "Task prompt for this local worker." },
              files: { type: "array", items: { type: "string" }, description: "Optional local file paths to read." },
            },
            required: ["prompt"],
          },
        },
        systemPrompt: { type: "string", description: "Optional shared system prompt for all local workers." },
      },
      required: ["tasks"],
    },
  },
  {
    name: "local_agent_start",
    description:
      "MANDATORY /swarm Stage 1 & Stage 2 Dynamic Routing target: Spawns up to 4 concurrent real tool-calling local qwen4-35b-a3b:iq4xs agents (local-1..4, up to 60 steps each) with 0 cloud tokens. ALWAYS assign the first 4 sub-agents to the LONG, TEDIOUS, EASY, high-token-volume tasks (boilerplate, multi-file edits, unit tests, docs, migrations, refactors—NOT quick 5-second chores), and use local_agent_wait(waitMode='any') to get alerted the moment a slot frees up so you can assign the next tedious task.",
    inputSchema: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          description: "Up to 4 concurrent local agent tasks to launch in parallel.",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Short role name (e.g. 'parser-fix')." },
              prompt: { type: "string", description: "Full task brief for this local agent." },
              owns: {
                type: "array",
                items: { type: "string" },
                description: "Workspace-relative file paths or globs this agent is permitted to write/edit.",
              },
              workspace: { type: "string", description: "Absolute path to the workspace root." },
              maxSteps: { type: "number", description: "Optional step cap (default from swarm-config.json, 60; clamped to 1..100)." },
            },
            required: ["prompt"],
          },
        },
      },
      required: ["tasks"],
    },
  },
  {
    name: "local_agent_status",
    description:
      "Check status, current step, last action, files changed, tok/s, and summary/error of local qwen4 agents launched by local_agent_start.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        jobIds: {
          type: "array",
          items: { type: "string" },
          description: "Job IDs returned by local_agent_start (omit to list recent agents).",
        },
      },
    },
  },
  {
    name: "local_agent_wait",
    description:
      "Wait up to 50 seconds for local qwen4 agents. With waitMode='any' (default when >1 jobIds), returns immediately as soon as ANY agent finishes and frees a slot so the orchestrator can decide what tedious task runs next; with waitMode='all', waits until all finish.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        jobIds: {
          type: "array",
          items: { type: "string" },
          description: "Job IDs returned by local_agent_start.",
        },
        timeoutSec: { type: "number", description: "Max seconds to wait (capped at 50)." },
        waitMode: {
          type: "string",
          enum: ["any", "all"],
          description: "'any' wakes as soon as any 1 agent finishes and frees a slot (default for >1 jobIds); 'all' waits for all agents.",
        },
      },
      required: ["jobIds"],
    },
  },
  {
    name: "local_write_file",
    description:
      "HIGH-SAVINGS direct file authoring: ServerPC qwen4-35b-a3b:iq4xs reads optional contextFiles locally, generates the full file, writes it directly to disk, and returns ONLY a compact manifest + skeleton (~10 lines) so you spend ~0 cloud output tokens. Use for new boilerplate, tests, scripts, configs, or >60-line files.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute target file path to create or overwrite." },
        instruction: { type: "string", description: "Clear specification of the file to write." },
        contextFiles: {
          type: "array",
          items: { type: "string" },
          description: "Optional local file paths qwen4 should read directly from disk as reference.",
        },
        systemPrompt: { type: "string", description: "Optional coding conventions or extra constraints." },
        overwrite: { type: "boolean", description: "Allow overwriting an existing file (default true)." },
      },
      required: ["path", "instruction"],
    },
  },
  {
    name: "local_edit_file",
    description:
      "HIGH-SAVINGS direct file editing: ServerPC qwen4-35b-a3b:iq4xs reads the target file locally, computes validated exact search/replace edits, applies them atomically to disk, and returns ONLY a compact diff summary. Use for repetitive/tedious edits, docstrings, logging, validation, or multi-line refactors.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute path of the existing file to edit." },
        instruction: { type: "string", description: "Clear description of the edits to apply." },
        contextFiles: {
          type: "array",
          items: { type: "string" },
          description: "Optional extra reference files for qwen4 to read locally.",
        },
        startLine: { type: "number", description: "Optional 1-indexed start line to scope the edit window." },
        endLine: { type: "number", description: "Optional 1-indexed end line to scope the edit window." },
      },
      required: ["path", "instruction"],
    },
  },
  {
    name: "local_read_smart",
    description:
      "Zero-block smart file reader: If total lines <= maxLines (default 150) and no query is given, returns exact line-numbered text instantly (0 LLM wait). If larger without a query, returns an instant symbol skeleton. If a query is given on larger files, qwen4 extracts only the relevant snippets and exact line numbers.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        files: {
          type: "array",
          items: { type: "string" },
          description: "Absolute file paths to inspect.",
        },
        query: {
          type: "string",
          description: "Optional question or symbol/logic to extract with exact line numbers.",
        },
        maxLines: {
          type: "number",
          description: "Threshold for instant full line-numbered read when query is omitted (default 150).",
        },
      },
      required: ["files"],
    },
  },
];

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", async (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }

  const { id, method, params } = req;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "local-aide", version: "3.3.0" },
      },
    });
    return;
  }

  if (method === "notifications/initialized" || id === undefined) return;

  if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }

  if (method === "tools/call") {
    try {
      const a = params?.arguments ?? {};
      const name = params?.name;

      if (name === "local_skeleton") {
        const t0 = performance.now();
        const files = Array.isArray(a.files) ? a.files.map(String) : [];
        const maxLines = Number(a.maxLines || 120);
        const text = files.map((f) => extractSkeleton(f, maxLines)).join("\n\n");
        let inBytes = 0;
        let rawTokens = 0;
        for (const f of files) {
          try {
            if (existsSync(f)) {
              const st = statSync(f);
              inBytes += st.size;
              if (st.size <= MAX_SKELETON_BYTES) rawTokens += countBpeTokens(readFileSync(f, "utf8"));
            }
          } catch {}
        }
        const outTokens = countBpeTokens(text);
        const savedTokens = Math.max(0, rawTokens - outTokens);
        const label = files.length === 1 ? `Outlined ${files[0].split(/[\\/]/).pop()}` : `Outlined ${files.length} files`;
        recordLocalTool("skeleton", savedTokens, performance.now() - t0, inBytes, Buffer.byteLength(text, "utf8"), label);
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: false } });
        return;
      }

      if (name === "local_repomap") {
        const t0 = performance.now();
        const dir = String(a.dir || defaultWorkspace());
        const text = buildRepoMap(dir, Number(a.maxFiles || 80));
        const outTokens = countBpeTokens(text);
        const label = `Mapped ${dir.split(/[\\/]/).filter(Boolean).pop() || dir}`;
        recordLocalTool("repomap", outTokens, performance.now() - t0, Buffer.byteLength(dir, "utf8"), Buffer.byteLength(text, "utf8"), label);
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: false } });
        return;
      }

      if (name === "local_agent_start") {
        const disabled = await getLocalAiDisabledReason();
        if (disabled) {
          send({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: `Local AI disabled (${disabled}). Local models cannot be used and are not required right now—proceed directly on the cloud model.` }],
              isError: true,
            },
          });
          return;
        }
        const swarmCfg = loadSwarmConfig();
        const MAX_LOCAL_SLOTS = Math.max(1, Math.min(8, Number(swarmCfg?.localAgentsFirst || 4)));
        const defaultMaxSteps = swarmCfg?.agent?.maxSteps || 60;
        const tasks = Array.isArray(a.tasks) ? a.tasks.slice(0, MAX_LOCAL_SLOTS) : [];
        if (tasks.length === 0) {
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "local_agent_start: empty tasks array" }], isError: true } });
          return;
        }
        mkdirSync(AGENTS_DIR, { recursive: true });
        const launched = [];
        for (let i = 0; i < tasks.length; i++) {
          const t = tasks[i] || {};
          const jobId = `la-${Date.now().toString(36)}-${i + 1}-${Math.random().toString(16).slice(2, 6)}`;
          const label = `local-${i + 1}`;
          const ws = String(t.workspace || defaultWorkspace()).trim() || defaultWorkspace();
          const owns = Array.isArray(t.owns) ? t.owns.map((x) => String(x || "").trim()).filter(Boolean) : [];
          const maxSteps = normalizeMaxSteps(t.maxSteps, defaultMaxSteps);
          const initState = {
            jobId,
            label,
            name: String(t.name || label),
            prompt: String(t.prompt || "").trim(),
            owns,
            workspace: ws,
            maxSteps,
            status: "queued",
            step: 0,
            lastAction: "queued",
            recentActions: [],
            filesChanged: [],
            summary: "",
            error: "",
            lastToolError: "",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          const jobFile = join(AGENTS_DIR, `${jobId}.json`);
          writeFileSync(jobFile, JSON.stringify(initState, null, 2), "utf8");
          const child = spawn(process.execPath, [RUNNER_SCRIPT, "--job-file", jobFile], {
            detached: true,
            stdio: "ignore",
            windowsHide: true,
          });
          child.unref();
          launched.push({ jobId, label, name: initState.name, owns, workspace: ws, maxSteps });
        }
        try {
          const now = new Date().toISOString();
          writeFileSync(LAST_AGENTS_FILE, now, "utf8");
          writeFileSync(LAST_CALL_FILE, now, "utf8");
        } catch {}
        const freeSlots = Math.max(0, MAX_LOCAL_SLOTS - launched.length);
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    jobIds: launched.map((x) => x.jobId),
                    maxSlots: MAX_LOCAL_SLOTS,
                    freeSlots,
                    agents: launched,
                  },
                  null,
                  2
                ),
              },
            ],
            isError: false,
          },
        });
        return;
      }

      if (name === "local_agent_status") {
        const MAX_LOCAL_SLOTS = 4;
        mkdirSync(AGENTS_DIR, { recursive: true });
        let ids = Array.isArray(a.jobIds) ? a.jobIds.map(String).filter(Boolean) : [];
        if (ids.length === 0) {
          ids = readdirSync(AGENTS_DIR)
            .filter((f) => f.endsWith(".json"))
            .map((f) => ({ f, m: statSync(join(AGENTS_DIR, f)).mtimeMs }))
            .sort((x, y) => y.m - x.m)
            .slice(0, 8)
            .map((x) => x.f.replace(/\.json$/, ""));
        }
        const statuses = ids.map((jid) => {
          const fp = join(AGENTS_DIR, `${jid}.json`);
          if (!existsSync(fp)) return { jobId: jid, status: "not_found" };
          try {
            const st = JSON.parse(readFileSync(fp, "utf8"));
            return formatAgentStatus(st);
          } catch (e) {
            return { jobId: jid, status: "read_error", error: e.message };
          }
        });
        const activeCount = statuses.filter((s) => s.status === "queued" || s.status === "running").length;
        const completedJobIds = statuses.filter((s) => s.status === "done" || s.status === "error").map((s) => s.jobId);
        const freeSlots = Math.max(0, MAX_LOCAL_SLOTS - activeCount);
        const payload = {
          activeCount,
          maxSlots: MAX_LOCAL_SLOTS,
          freeSlots,
          completedJobIds,
          slotAvailableNotice: freeSlots > 0 ? `${freeSlots} of ${MAX_LOCAL_SLOTS} local qwen4 slots are free for the next tedious task.` : "",
          agents: statuses,
        };
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: false } });
        return;
      }

      if (name === "local_agent_wait") {
        const MAX_LOCAL_SLOTS = 4;
        const ids = Array.isArray(a.jobIds) ? a.jobIds.map(String).filter(Boolean) : [];
        if (ids.length === 0) {
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "local_agent_wait: empty jobIds" }], isError: true } });
          return;
        }
        const waitMode = String(a.waitMode || (ids.length > 1 ? "any" : "all")).toLowerCase() === "all" ? "all" : "any";
        const timeoutSec = Math.min(50, Math.max(1, Number(a.timeoutSec || 45)));
        const deadline = Date.now() + timeoutSec * 1000;
        const readAll = () =>
          ids.map((jid) => {
            const fp = join(AGENTS_DIR, `${jid}.json`);
            if (!existsSync(fp)) return { jobId: jid, status: "not_found" };
            try { return JSON.parse(readFileSync(fp, "utf8")); } catch { return { jobId: jid, status: "running" }; }
          });
        const isActive = (s) => s.status === "queued" || s.status === "running";
        let cur = readAll();
        const shouldContinue = (list) =>
          waitMode === "any"
            ? list.every(isActive)
            : list.some(isActive);
        while (Date.now() < deadline && shouldContinue(cur)) {
          await new Promise((r) => setTimeout(r, 400));
          cur = readAll();
        }
        const out = cur.map(formatAgentStatus);
        const activeCount = out.filter(isActive).length;
        const newlyCompleted = out.filter((s) => !isActive(s)).map((s) => s.jobId);
        const freeSlots = Math.max(0, MAX_LOCAL_SLOTS - activeCount);
        const payload = {
          waitMode,
          newlyCompleted,
          activeCount,
          maxSlots: MAX_LOCAL_SLOTS,
          freeSlots,
          slotAvailableNotice: freeSlots > 0 ? `${freeSlots} of ${MAX_LOCAL_SLOTS} local qwen4 slots are free — orchestrator may assign the next tedious task.` : "",
          agents: out,
        };
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: false } });
        return;
      }

      if (name === "local_swarm") {
        const disabled = await getLocalAiDisabledReason();
        if (disabled) {
          send({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: `Local AI disabled (${disabled}). Local models cannot be used and are not required right now—proceed directly on the cloud model.` }],
              isError: true,
            },
          });
          return;
        }
        const tasks = Array.isArray(a.tasks) ? a.tasks : [];
        if (tasks.length === 0) {
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "local_swarm: empty tasks array" }], isError: true } });
          return;
        }
        const sysPrompt = String(a.systemPrompt ?? "");
        const results = [];
        for (let i = 0; i < tasks.length; i += 4) {
          const batch = tasks.slice(i, i + 4);
          const batchOut = await Promise.all(
            batch.map(async (t, idx) => {
              const label = String(t?.name || `local-worker-${i + idx + 1}`);
              const prompt = String(t?.prompt ?? "").trim();
              const files = Array.isArray(t?.files) ? t.files.map(String).filter(Boolean) : [];
              if (!prompt && files.length === 0) return `### ${label}\n[error] empty prompt`;
              const res = await runPsJson({ prompt, files, systemPrompt: sysPrompt });
              return `### ${label}${res.isError ? " [error]" : ""}\n${res.text}`;
            })
          );
          results.push(...batchOut);
        }
        try {
          mkdirSync(STATE_DIR, { recursive: true });
          const now = new Date().toISOString();
          writeFileSync(LAST_SWARM_FILE, now, "utf8");
          writeFileSync(LAST_CALL_FILE, now, "utf8");
        } catch {}
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: results.join("\n\n") }], isError: false } });
        return;
      }

      if (name === "local_git") {
        const disabled = await getLocalAiDisabledReason();
        if (disabled) {
          send({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: `Local AI disabled (${disabled}). Local models cannot be used and are not required right now—run git directly on the cloud model.` }],
              isError: true,
            },
          });
          return;
        }
        const repoDir = String(a.repoDir || defaultWorkspace());
        const action = String(a.action || "commit_and_push").toLowerCase();
        const remote = String(a.remote || "origin").trim() || "origin";
        const branch = String(a.branch || "HEAD").trim() || "HEAD";
        const files = Array.isArray(a.files) ? a.files.map(String).filter(Boolean) : [];
        const runGit = (gitArgs) =>
          execFileSync("git", ["-C", repoDir, ...gitArgs], {
            encoding: "utf8",
            windowsHide: true,
            timeout: 60000,
          }).trim();

        if (action === "status") {
          const st = runGit(["status", "--short"]);
          const head = runGit(["log", "-n", "3", "--oneline"]);
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `STATUS:\n${st || "(clean)"}\n\nRECENT:\n${head}` }], isError: false } });
          return;
        }

        const outLines = [];
        if (action === "commit" || action === "commit_and_push") {
          if (files.length > 0) {
            runGit(["add", "--", ...files]);
          } else {
            runGit(["add", "-A"]);
          }
          const stagedList = runGit(["diff", "--staged", "--name-only"]);
          if (!stagedList) {
            outLines.push("Nothing staged to commit.");
          } else {
            let commitMsg = String(a.message || "").trim();
            if (!commitMsg) {
              const draft = await runPsJson({
                gitDiff: true,
                modeOverride: "git",
                repoDir,
                staged: true,
                prompt:
                  "Write ONLY a single concise imperative git commit subject line (<=72 characters, no quotes, no markdown, no code fences, no body) summarizing these staged changes.",
              });
              if (!draft.isError && draft.text) {
                commitMsg = draft.text.split(/\r?\n/)[0].replace(/^["'`]+|["'`]+$/g, "").trim().slice(0, 72);
              }
              if (!commitMsg) commitMsg = "Update project files";
            }
            const commitOut = runGit(["commit", "-m", commitMsg]);
            outLines.push(`COMMITTED: ${commitMsg}`);
            outLines.push(commitOut.split(/\r?\n/)[0] || "");
          }
        }

        if (action === "push" || action === "commit_and_push") {
          const pushOut = runGit(["push", remote, branch]);
          outLines.push(`PUSHED: ${remote} ${branch}${pushOut ? ` (${pushOut})` : ""}`);
        }

        const head = runGit(["log", "-n", "1", "--oneline"]);
        outLines.push(`HEAD: ${head}`);
        try {
          mkdirSync(STATE_DIR, { recursive: true });
          const now = new Date().toISOString();
          writeFileSync(LAST_CALL_FILE, now, "utf8");
          writeFileSync(join(STATE_DIR, "last-llm-call.txt"), now, "utf8");
        } catch {}
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: outLines.filter(Boolean).join("\n") }], isError: false } });
        return;
      }

      if (name === "local_read_smart") {
        const t0 = performance.now();
        const files = Array.isArray(a.files) ? a.files.map((x) => String(x || "").trim()).filter(Boolean) : [];
        if (files.length === 0) {
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "local_read_smart: files array is required" }], isError: true } });
          return;
        }
        const missing = files.filter((f) => !existsSync(f));
        if (missing.length > 0) {
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `local_read_smart: file not found: ${missing.join(", ")}` }], isError: true } });
          return;
        }
        const query = String(a.query ?? "").trim();
        const maxLines = Math.max(20, Math.min(400, Number(a.maxLines || 150)));
        let totalLines = 0;
        let totalBytes = 0;
        let rawTokens = 0;
        const smallBlocks = [];
        for (const f of files) {
          const st = statSync(f);
          totalBytes += st.size;
          if (st.size <= 256 * 1024) {
            const content = readFileSync(f, "utf8");
            const lines = content.split(/\r?\n/);
            totalLines += lines.length;
            rawTokens += countBpeTokens(content);
            if (!query && totalLines <= maxLines) {
              const numbered = lines.map((l, idx) => `${idx + 1}: ${l}`).join("\n");
              smallBlocks.push(`=== FILE: ${f} (${lines.length} lines) ===\n${numbered}`);
            }
          } else {
            totalLines += maxLines + 1;
          }
        }
        if (!query && totalLines <= maxLines && smallBlocks.length === files.length) {
          const outText = smallBlocks.join("\n\n");
          touchLocalSessionFiles(false);
          recordLocalTool("read-smart", 0, performance.now() - t0, totalBytes, Buffer.byteLength(outText, "utf8"), `Instant read: ${files.map((f) => basename(f)).join(", ")}`);
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: outText }], isError: false } });
          return;
        }
        if (!query) {
          const skelText = files.map((f) => extractSkeleton(f, 120)).join("\n\n");
          const outTokens = countBpeTokens(skelText);
          const savedTokens = Math.max(0, rawTokens - outTokens);
          touchLocalSessionFiles(false);
          recordLocalTool("read-smart", savedTokens, performance.now() - t0, totalBytes, Buffer.byteLength(skelText, "utf8"), `Smart skeleton: ${files.map((f) => basename(f)).join(", ")}`);
          send({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: `${skelText}\n\n[Tip: Pass query="..." to local_read_smart to extract specific logic via qwen4, or use read_file with StartLine/EndLine.]` }],
              isError: false,
            },
          });
          return;
        }
        const disabled = await getLocalAiDisabledReason();
        if (disabled) {
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Local AI disabled (${disabled}). Proceed directly on the cloud model.` }], isError: true } });
          return;
        }
        const { isError, text } = await runPsJson({
          modeOverride: "files",
          files,
          systemPrompt:
            "You are a precise code extractor. Answer the query concisely using ONLY facts from the provided files, citing exact file paths and approximate line numbers / symbol names. Keep output compact.",
          prompt: `Query: ${query}`,
          summaryOverride: `Smart read (${files.map((f) => basename(f)).join(", ")}): ${query.slice(0, 45)}`,
        });
        if (!isError) touchLocalSessionFiles(true);
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError } });
        return;
      }

      if (name === "local_write_file") {
        const targetPath = String(a.path ?? "").trim();
        const instruction = String(a.instruction ?? "").trim();
        const overwrite = a.overwrite !== false;
        const contextFiles = Array.isArray(a.contextFiles) ? a.contextFiles.map((x) => String(x || "").trim()).filter(Boolean) : [];
        if (!targetPath || !instruction) {
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "local_write_file: both 'path' and 'instruction' are required" }], isError: true } });
          return;
        }
        if (!overwrite && existsSync(targetPath)) {
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `local_write_file: file already exists and overwrite=false: ${targetPath}` }], isError: true } });
          return;
        }
        const disabled = await getLocalAiDisabledReason();
        if (disabled) {
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Local AI disabled (${disabled}). Proceed directly on the cloud model.` }], isError: true } });
          return;
        }
        const extraSys = String(a.systemPrompt ?? "").trim();
        const sys = [
          "You are a senior software engineer authoring a complete production file.",
          "Output ONLY the exact raw file contents to write to disk.",
          "Do NOT include prose, explanations, or markdown commentary outside the file contents.",
          extraSys,
        ].filter(Boolean).join("\n");
        const { isError, text } = await runPsJson({
          modeOverride: "write",
          files: contextFiles,
          systemPrompt: sys,
          prompt: `Target file path: ${targetPath}\n\nInstruction:\n${instruction}`,
          noAutoCompact: true,
          numPredict: 8192,
          summaryOverride: `Local write: ${basename(targetPath)}`,
        });
        if (isError || !text.trim()) {
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: text || "local_write_file: empty model output" }], isError: true } });
          return;
        }
        const finalBody = stripOuterCodeFence(text);
        mkdirSync(dirname(targetPath), { recursive: true });
        writeFileSync(targetPath, finalBody.endsWith("\n") ? finalBody : finalBody + "\n", "utf8");
        touchLocalSessionFiles(true);
        const lineCount = finalBody.split(/\r?\n/).length;
        const byteCount = Buffer.byteLength(finalBody, "utf8");
        const skel = extractSkeleton(targetPath, 40);
        const manifest = `WROTE: ${targetPath} (${lineCount} lines, ${byteCount} bytes)\n${skel}`;
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: manifest }], isError: false } });
        return;
      }

      if (name === "local_edit_file") {
        const targetPath = String(a.path ?? "").trim();
        const instruction = String(a.instruction ?? "").trim();
        const contextFiles = Array.isArray(a.contextFiles) ? a.contextFiles.map((x) => String(x || "").trim()).filter(Boolean) : [];
        if (!targetPath || !instruction) {
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "local_edit_file: both 'path' and 'instruction' are required" }], isError: true } });
          return;
        }
        if (!existsSync(targetPath)) {
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `local_edit_file: file not found: ${targetPath}` }], isError: true } });
          return;
        }
        const disabled = await getLocalAiDisabledReason();
        if (disabled) {
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Local AI disabled (${disabled}). Proceed directly on the cloud model.` }], isError: true } });
          return;
        }
        const original = readFileSync(targetPath, "utf8");
        const origLines = original.split(/\r?\n/);
        const startLine = Math.max(1, Number(a.startLine || 1));
        const endLine = Math.min(origLines.length, Number(a.endLine || origLines.length));
        const snippet = origLines.slice(startLine - 1, endLine).join("\n");
        const sys = [
          "You are a precise code editor. Return ONLY a valid JSON object (no prose) of the form:",
          '{"summary":"one concise sentence","edits":[{"target":"exact verbatim substring from the file","replacement":"replacement text"}]}',
          "Rules: Every 'target' MUST appear verbatim and uniquely in the target file snippet (include 1-2 surrounding lines if needed for uniqueness). Preserve indentation and line endings.",
        ].join("\n");
        const editPrompt = [
          `Target file: ${targetPath} (lines ${startLine}-${endLine} of ${origLines.length})`,
          `Instruction: ${instruction}`,
          "",
          `=== TARGET FILE SNIPPET ===`,
          snippet,
        ].join("\n");
        const { isError, text } = await runPsJson({
          modeOverride: "edit",
          files: contextFiles,
          systemPrompt: sys,
          prompt: editPrompt,
          noAutoCompact: true,
          numPredict: 6144,
          summaryOverride: `Local edit: ${basename(targetPath)}`,
        });
        if (isError || !text.trim()) {
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: text || "local_edit_file: empty model output" }], isError: true } });
          return;
        }
        const parsed = parseJsonObjectLoose(text);
        const edits = Array.isArray(parsed?.edits) ? parsed.edits : [];
        if (edits.length === 0) {
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `local_edit_file: model returned no valid edits JSON. Raw snippet: ${text.slice(0, 300)}` }], isError: true } });
          return;
        }
        // Validate every target before mutating disk (atomic apply)
        let working = original;
        const useCrlf = original.includes("\r\n");
        for (let idx = 0; idx < edits.length; idx++) {
          const e = edits[idx];
          let tgt = String(e?.target ?? "");
          let rep = String(e?.replacement ?? "");
          if (!tgt) {
            send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `local_edit_file: edit #${idx + 1} has empty target (file unchanged)` }], isError: true } });
            return;
          }
          if (!working.includes(tgt) && useCrlf) {
            const crlfTgt = tgt.replace(/\r?\n/g, "\r\n");
            if (working.includes(crlfTgt)) {
              tgt = crlfTgt;
              rep = rep.replace(/\r?\n/g, "\r\n");
            }
          }
          if (!working.includes(tgt)) {
            send({
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: `local_edit_file: edit #${idx + 1} target not found verbatim in ${targetPath} (file unchanged). Target preview: ${tgt.slice(0, 140)}` }],
                isError: true,
              },
            });
            return;
          }
          working = working.replace(tgt, () => rep);
        }
        writeFileSync(targetPath, working, "utf8");
        touchLocalSessionFiles(true);
        const diff = buildCompactDiffSummary(original, working, 24);
        const summaryLine = String(parsed?.summary || `Applied ${edits.length} edit(s)`).trim();
        const out = `EDITED: ${targetPath} (${edits.length} edit(s), +${diff.addedCount}/-${diff.removedCount} lines near L${diff.startLine})\nSummary: ${summaryLine}\n${diff.preview}`;
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: out }], isError: false } });
        return;
      }

      let psPayload = null;
      if (name === "local_aide") {
        const prompt = String(a.prompt ?? "").trim();
        const files = Array.isArray(a.files) ? a.files.map(String).filter(Boolean) : [];
        if (!prompt && files.length === 0) {
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "local_aide: empty prompt" }], isError: true } });
          return;
        }
        psPayload = { prompt, files, systemPrompt: String(a.systemPrompt ?? "") };
      } else if (name === "local_search") {
        const pattern = String(a.pattern ?? "").trim();
        if (!pattern) {
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "local_search: empty pattern" }], isError: true } });
          return;
        }
        psPayload = {
          searchDir: String(a.searchDir || defaultWorkspace()),
          pattern,
          prompt: String(a.prompt ?? "").trim() || "Summarize matches.",
        };
      } else if (name === "local_diff") {
        psPayload = {
          gitDiff: true,
          repoDir: String(a.repoDir || defaultWorkspace()),
          staged: Boolean(a.staged),
          prompt: String(a.prompt ?? "").trim() || "Summarize and review this git diff.",
        };
      } else if (name === "local_run_triage") {
        const command = String(a.command ?? "").trim();
        if (!command) {
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "local_run_triage: empty command" }], isError: true } });
          return;
        }
        psPayload = {
          command,
          cwd: String(a.cwd || defaultWorkspace()),
          prompt: String(a.prompt ?? "").trim() || "Triage this command output.",
        };
      } else if (name === "local_compact") {
        const rawText = String(a.text ?? "").trim();
        if (!rawText) {
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "local_compact: empty text" }], isError: true } });
          return;
        }
        const goal = a.goal ? ` Preserve: ${a.goal}` : "";
        psPayload = {
          systemPrompt: "Compress the input into a dense, factual bullet summary under 200 tokens. Keep file paths, symbols, errors, and decisions; drop filler.",
          prompt: `Compact this context.${goal}\n\n${rawText}`,
        };
      } else {
        send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${name}` } });
        return;
      }

      const disabled = await getLocalAiDisabledReason();
      if (disabled) {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `Local AI disabled (${disabled}). Local models cannot be used and are not required right now—proceed directly on the cloud model.` }],
            isError: true,
          },
        });
        return;
      }

      const { isError, text } = await runPsJson(psPayload);
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError } });
    } catch (err) {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: err?.message || "internal error" }], isError: true } });
    }
    return;
  }

  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
});
