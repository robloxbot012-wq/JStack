import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import http from "node:http";
import https from "node:https";
import { join, resolve } from "node:path";
import {
  getMachineName,
  getModelName,
  httpRequestJson,
  resolveOllamaEndpoint,
  STATE_DIR,
} from "./runtime-config.mjs";
import { getLocalAiDisabledReason } from "./training-guard.mjs";
import { recordLocalFailure, recordLocalSuccess } from "./circuit-breaker.mjs";

const CACHE_DIR = join(STATE_DIR, "cache");
const OUTPUTS_DIR = join(STATE_DIR, "outputs");
const SLOTS_DIR = join(STATE_DIR, "slots");
const USAGE_LOG = join(STATE_DIR, "usage.log");
const TELEMETRY_LOG = join(STATE_DIR, "telemetry.jsonl");
const LAST_CALL_FILE = join(STATE_DIR, "last-call.txt");
const LAST_LLM_CALL_FILE = join(STATE_DIR, "last-llm-call.txt");
const MAX_SLOTS = 4;
const MAX_FILES_CHARS = 80000;
const SLOT_WAIT_MAX_MS = 12000;
const SHORT_CIRCUIT_MAX_CHARS = 1800;
const SHORT_CIRCUIT_MAX_LINES = 40;
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_MAX_BYTES = 250 * 1024 * 1024;
const CACHE_PRUNE_INTERVAL_MS = 5 * 60 * 1000;
const COMPACT_THRESHOLD_BYTES = 8 * 1024;
const OUTPUTS_MAX_FILES = 100;
const OUTPUTS_MAX_BYTES = 50 * 1024 * 1024;
let _lastCachePruneMs = 0;
const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", ".next", ".venv", "venv",
  "__pycache__", "target", "bin", "obj", ".idea", ".vscode", ".cursor", "coverage",
]);

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function acquireSlot(timeoutMs = SLOT_WAIT_MAX_MS) {
  mkdirSync(SLOTS_DIR, { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const host = getMachineName();
  while (Date.now() < deadline) {
    for (let i = 1; i <= MAX_SLOTS; i++) {
      const slotPath = join(SLOTS_DIR, `slot-${i}.lock`);
      if (existsSync(slotPath)) {
        try {
          const st = statSync(slotPath);
          const ageMs = Date.now() - st.mtimeMs;
          let stale = ageMs > 95 * 60 * 1000;
          if (!stale) {
            const owner = readFileSync(slotPath, "utf8").trim();
            const m = owner.match(/^([^:]+):(\d+)/);
            if (m && m[1] === host && !isPidAlive(Number(m[2]))) stale = true;
          }
          if (stale) unlinkSync(slotPath);
        } catch {}
      }
      try {
        const fd = openSync(slotPath, "wx");
        writeSync(fd, `${host}:${process.pid}\n`);
        closeSync(fd);
        return { slotNum: i, slotPath };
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

export function normalizeForCache(text) {
  return String(text || "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g, "<ISO_TS>")
    .trim();
}

export function getActiveModelGeneration() {
  try {
    const amPath = join(STATE_DIR, "active-model.json");
    if (existsSync(amPath)) {
      const am = JSON.parse(readFileSync(amPath, "utf8"));
      const ver = String(am?.version || "base").trim() || "base";
      const dig = String(am?.digest || "").replace(/^sha256:/i, "").trim().slice(0, 12);
      return dig ? `${ver}@${dig}` : ver;
    }
  } catch {}
  return "base";
}

export function getPromptHash(model, sys, usr) {
  const normSys = normalizeForCache(sys);
  const normUsr = normalizeForCache(usr);
  const modelGen = getActiveModelGeneration();
  const raw = `v3|${model.length}:${model}@${modelGen}|${normSys.length}:${normSys}|${normUsr.length}:${normUsr}`;
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

export function pruneCacheLru(cacheDir = CACHE_DIR, maxBytes = CACHE_MAX_BYTES, ttlMs = CACHE_TTL_MS) {
  let removedExpired = 0;
  let removedLru = 0;
  let remainingBytes = 0;
  try {
    if (!existsSync(cacheDir)) return { removedExpired, removedLru, remainingBytes };
    const now = Date.now();
    const groups = new Map();
    for (const name of readdirSync(cacheDir)) {
      let base = null;
      if (name.endsWith(".meta.json")) base = name.slice(0, -10);
      else if (name.endsWith(".txt")) base = name.slice(0, -4);
      else continue;
      const fullPath = join(cacheDir, name);
      try {
        const st = statSync(fullPath);
        if (!st.isFile()) continue;
        let g = groups.get(base);
        if (!g) {
          g = { files: [], totalBytes: 0, mtimeMs: 0 };
          groups.set(base, g);
        }
        g.files.push(fullPath);
        g.totalBytes += st.size;
        if (st.mtimeMs > g.mtimeMs) g.mtimeMs = st.mtimeMs;
      } catch {}
    }

    const active = [];
    for (const g of groups.values()) {
      if (now - g.mtimeMs > ttlMs) {
        for (const f of g.files) {
          try { unlinkSync(f); } catch {}
        }
        removedExpired++;
      } else {
        active.push(g);
        remainingBytes += g.totalBytes;
      }
    }

    if (remainingBytes > maxBytes) {
      active.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const g of active) {
        if (remainingBytes <= maxBytes) break;
        for (const f of g.files) {
          try { unlinkSync(f); } catch {}
        }
        remainingBytes -= g.totalBytes;
        removedLru++;
      }
    }
  } catch {}
  return { removedExpired, removedLru, remainingBytes: Math.max(0, remainingBytes) };
}

export function pruneOutputsDir(outputsDir = OUTPUTS_DIR, maxFiles = OUTPUTS_MAX_FILES, maxBytes = OUTPUTS_MAX_BYTES) {
  let removed = 0;
  try {
    if (!existsSync(outputsDir)) return { removed };
    const entries = [];
    let totalBytes = 0;
    for (const name of readdirSync(outputsDir)) {
      if (!name.endsWith(".txt")) continue;
      const fullPath = join(outputsDir, name);
      try {
        const st = statSync(fullPath);
        if (!st.isFile()) continue;
        entries.push({ fullPath, size: st.size, mtimeMs: st.mtimeMs });
        totalBytes += st.size;
      } catch {}
    }
    if (entries.length <= maxFiles && totalBytes <= maxBytes) return { removed };
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let remainingCount = entries.length;
    for (const e of entries) {
      if (remainingCount <= maxFiles && totalBytes <= maxBytes) break;
      try { unlinkSync(e.fullPath); } catch {}
      remainingCount--;
      totalBytes -= e.size;
      removed++;
    }
  } catch {}
  return { removed };
}

export async function compactLargeOutput(
  endpoint,
  model,
  rawText,
  jobId,
  { mode = "prompt", thresholdBytes = COMPACT_THRESHOLD_BYTES, outputsDir = OUTPUTS_DIR, streamFn = streamOllamaChat } = {}
) {
  const text = String(rawText || "");
  const rawBytes = Buffer.byteLength(text, "utf8");
  if (mode === "compact" || mode === "git" || rawBytes <= thresholdBytes) {
    return { compacted: false, text, rawPath: null, rawBytes, compactBytes: rawBytes };
  }

  let rawPath = null;
  try {
    mkdirSync(outputsDir, { recursive: true });
    rawPath = join(outputsDir, `${jobId}.txt`);
    writeFileSync(rawPath, text, "utf8");
    pruneOutputsDir(outputsDir);
  } catch {
    rawPath = null;
  }

  try {
    const compPayload = {
      model,
      messages: [
        {
          role: "system",
          content:
            "You are a technical output compactor. Preserve all exact file paths, line numbers, symbol names, error messages, exit codes, and key facts. Strip repetitive noise, progress bars, and boilerplate. Keep the result concise and under 1200 tokens. Output only the compacted summary.",
        },
        { role: "user", content: text.slice(0, 48000) },
      ],
      stream: true,
      think: false,
      options: { temperature: 0, num_predict: 1024 },
    };
    const compRes = await streamFn(endpoint, compPayload, { timeoutMs: 45000 });
    const compactedBody = String(compRes?.content || "").trim();
    const compactBytes = Buffer.byteLength(compactedBody, "utf8");
    if (!compRes?.ok || !compactedBody || compactBytes >= rawBytes) {
      return { compacted: false, text, rawPath, rawBytes, compactBytes: rawBytes };
    }
    const savedRef = rawPath ? `; full verbatim output saved to ${rawPath}` : "";
    const footer = `\n\n[Auto-compacted from ${(rawBytes / 1024).toFixed(1)}KB -> ${(compactBytes / 1024).toFixed(1)}KB${savedRef}]`;
    return { compacted: true, text: `${compactedBody}${footer}`, rawPath, rawBytes, compactBytes };
  } catch {
    return { compacted: false, text, rawPath, rawBytes, compactBytes: rawBytes };
  }
}

function getTaskSummary(rawPrompt, mode) {
  const first = String(rawPrompt || "")
    .split(/\r?\n/)
    .find((l) => l.trim().length > 0) || `${mode} task`;
  const clean = first.replace(/\s+/g, " ").trim();
  return clean.length > 90 ? clean.slice(0, 87) + "..." : clean;
}

function redactTrainingText(text) {
  if (!text) return "";
  let s = String(text);
  s = s.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]");
  s = s.replace(/\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp|mssql):\/\/[^\s"'<>]+/gi, "[REDACTED_DB_URI]");
  s = s.replace(/\bsk-ant-[A-Za-z0-9_-]{20,}/g, "[REDACTED_ANTHROPIC_KEY]");
  s = s.replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, "[REDACTED_API_KEY]");
  s = s.replace(/\bAIza[0-9A-Za-z_-]{30,}/g, "[REDACTED_GOOGLE_KEY]");
  s = s.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, "[REDACTED_GH_TOKEN]");
  s = s.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]");
  s = s.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_JWT]");
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi, "Bearer [REDACTED_TOKEN]");
  s = s.replace(/\b(password|passwd|secret|api_?key|access_?token|auth_?token)\s*([=:])\s*["']?[^\s"',;]{6,}["']?/gi, "$1$2[REDACTED]");
  return s;
}

function sendTelemetry(endpoint, pathSuffix, obj) {
  if (!endpoint?.monitorBaseUrl) return;
  httpRequestJson(`${endpoint.monitorBaseUrl}${pathSuffix}`, {
    method: "POST",
    headers: endpoint.headers || {},
    body: obj,
    timeoutMs: 1500,
  }).catch(() => {});
}

function writeLocalLogs(mode, targetHost, promptBytes, replyBytes, rec) {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    const now = new Date().toISOString();
    appendFileSync(USAGE_LOG, `${now}\t${getMachineName()}\t${targetHost}\t${mode}\t${promptBytes}\t${replyBytes}\n`, "utf8");
    appendFileSync(TELEMETRY_LOG, JSON.stringify(rec) + "\n", "utf8");
    if (process.env.LOCAL_AIDE_BACKGROUND !== "1") {
      writeFileSync(LAST_CALL_FILE, now, "utf8");
      writeFileSync(LAST_LLM_CALL_FILE, now, "utf8");
    }
  } catch {}
}

function searchDirectoryFallback(dir, pattern, maxMatches = 100) {
  const matches = [];
  let rx = null;
  try { rx = new RegExp(pattern, "i"); } catch {}
  const walk = (d, depth) => {
    if (depth > 8 || matches.length >= maxMatches) return;
    let entries = [];
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (matches.length >= maxMatches) break;
      const full = join(d, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) walk(full, depth + 1);
      } else if (ent.isFile()) {
        try {
          if (statSync(full).size > 512 * 1024) continue;
          const lines = readFileSync(full, "utf8").split(/\r?\n/);
          for (let i = 0; i < lines.length && matches.length < maxMatches; i++) {
            const hit = rx ? rx.test(lines[i]) : lines[i].toLowerCase().includes(pattern.toLowerCase());
            if (hit) matches.push(`${full}:${i + 1}:${lines[i]}`);
          }
        } catch {}
      }
    }
  };
  walk(resolve(dir), 0);
  return matches.join("\n");
}

function runLocalSearch(searchDir, pattern) {
  try {
    const rg = spawnSync("rg", ["-n", "--max-count", "50", "--no-heading", pattern, searchDir], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 20000,
    });
    if (!rg.error && (rg.status === 0 || rg.status === 1)) {
      return (rg.stdout || "").trim();
    }
  } catch {}
  return searchDirectoryFallback(searchDir, pattern, 100);
}

function runLocalGitDiff(repoDir, staged) {
  const args = ["-C", repoDir, "diff"];
  if (staged) args.push("--staged");
  try {
    return execFileSync("git", args, { encoding: "utf8", windowsHide: true, timeout: 20000 }).trim();
  } catch (err) {
    return String(err?.stdout || err?.stderr || err?.message || "").trim();
  }
}

function runLocalCommand(command, cwd) {
  const isWin = process.platform === "win32";
  const shell = isWin ? "powershell.exe" : "/bin/sh";
  const shellArgs = isWin ? ["-NoProfile", "-Command", command] : ["-c", command];
  const res = spawnSync(shell, shellArgs, {
    cwd: cwd || process.cwd(),
    encoding: "utf8",
    windowsHide: true,
    timeout: 60000,
  });
  const out = `${res.stdout || ""}${res.stderr ? "\n" + res.stderr : ""}`.trim();
  return { code: typeof res.status === "number" ? res.status : 1, out };
}

function readFileBounded(filePath, maxBytes = MAX_FILES_CHARS) {
  const st = statSync(filePath);
  if (st.size <= maxBytes) return readFileSync(filePath, "utf8");
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return buf.toString("utf8", 0, bytesRead) + `\n...(truncated from ${Math.round(st.size / 1024)}KB to ${Math.round(maxBytes / 1024)}KB)`;
  } finally {
    closeSync(fd);
  }
}

function streamOllamaChat(
  endpoint,
  payloadObj,
  { timeoutMs = 60000, ttftMs = 25000, idleStreamMs = 15000, onTick = null } = {}
) {
  return new Promise((resolvePromise) => {
    const urlStr = `${endpoint.ollamaBaseUrl}/api/chat`;
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      return resolvePromise({ ok: false, status: 0, error: "invalid ollama url" });
    }
    const mod = parsed.protocol === "https:" ? https : http;
    const bodyBuf = Buffer.from(JSON.stringify(payloadObj), "utf8");
    const headers = {
      ...(endpoint.headers || {}),
      "Content-Type": "application/json; charset=utf-8",
      Accept: "application/x-ndjson",
      "Content-Length": bodyBuf.length,
    };

    const effectiveTtftMs = Math.max(1000, Math.min(timeoutMs, ttftMs));
    const effectiveIdleMs = Math.max(1000, Math.min(timeoutMs, idleStreamMs));
    let done = false;
    let hardTimer = null;
    let stallTimer = null;
    let req = null;

    const finish = (val) => {
      if (!done) {
        done = true;
        if (hardTimer) clearTimeout(hardTimer);
        if (stallTimer) clearTimeout(stallTimer);
        resolvePromise(val);
      }
    };

    const abortRequest = (reason) => {
      if (done) return;
      if (req) {
        req.removeAllListeners("error");
        req.on("error", () => {});
        try { req.destroy(); } catch {}
      }
      finish({ ok: false, status: 0, timedOut: true, error: reason });
    };

    const resetStallTimer = (ms, label) => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => abortRequest(label), ms);
    };

    req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: "POST",
        timeout: Math.min(timeoutMs, Math.max(effectiveTtftMs, effectiveIdleMs) + 2000),
        headers,
      },
      (res) => {
        res.setEncoding("utf8");
        let rawErr = "";
        let buf = "";
        let content = "";
        let promptTokens = 0;
        let completionTokens = 0;
        let evalDuration = 0;
        let tokChunks = 0;
        let firstTokMs = -1;
        let lastTickMs = 0;
        let prevTickChunks = 0;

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
            if (hasTok) {
              const now = Date.now();
              if (firstTokMs < 0) {
                firstTokMs = now;
                lastTickMs = now;
              }
              tokChunks++;
              resetStallTimer(effectiveIdleMs, `stream stalled (${Math.round(effectiveIdleMs / 1000)}s idle)`);
            }
          }
          const now = Date.now();
          if (onTick && firstTokMs >= 0 && now - lastTickMs >= 500 && tokChunks > prevTickChunks) {
            const dtSec = (now - lastTickMs) / 1000;
            const delta = tokChunks - prevTickChunks;
            const liveTps =
              delta >= 3 && dtSec >= 0.25
                ? Math.round((delta / dtSec) * 10) / 10
                : Math.round((tokChunks / Math.max(0.1, (now - firstTokMs) / 1000)) * 10) / 10;
            lastTickMs = now;
            prevTickChunks = tokChunks;
            try { onTick(liveTps); } catch {}
          }
          if (chunk?.done === true) {
            if (chunk.prompt_eval_count) promptTokens = Number(chunk.prompt_eval_count);
            if (chunk.eval_count) completionTokens = Number(chunk.eval_count);
            if (chunk.eval_duration) evalDuration = Number(chunk.eval_duration);
          }
        };

        res.on("data", (chunk) => {
          if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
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
          if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
            return finish({ ok: false, status: res.statusCode || 0, error: rawErr.slice(0, 300) || `HTTP ${res.statusCode}` });
          }
          if (buf.trim()) processLine(buf);
          finish({ ok: true, status: 200, content: content.trim(), promptTokens, completionTokens, evalDuration });
        });
        res.on("error", (err) => finish({ ok: false, status: 0, error: err?.message || "response stream error" }));
      }
    );

    hardTimer = setTimeout(() => {
      abortRequest(`timed out after ${Math.round(timeoutMs / 1000)}s`);
    }, timeoutMs);
    resetStallTimer(effectiveTtftMs, `first-token timeout after ${Math.round(effectiveTtftMs / 1000)}s`);

    req.on("timeout", () => {
      abortRequest("stream stalled (socket timeout)");
    });
    req.on("error", (err) => finish({ ok: false, status: 0, error: err?.message || "network error" }));
    req.write(bodyBuf);
    req.end();
  });
}

async function generatePlainSummary(endpoint, model, rawPrompt, mode, fallback) {
  try {
    const snippet = rawPrompt.length > 450 ? rawPrompt.slice(0, 450) : rawPrompt;
    const res = await httpRequestJson(`${endpoint.ollamaBaseUrl}/api/chat`, {
      method: "POST",
      headers: endpoint.headers || {},
      timeoutMs: 3000,
      body: {
        model,
        messages: [
          {
            role: "user",
            content: `In 5-10 words of plain English (past tense, e.g. 'Summarized serial driver reliability fixes'), state what this task did. Output ONLY that one short phrase.\n\nMode: ${mode}\nPrompt: ${snippet}`,
          },
        ],
        stream: false,
        think: false,
        options: { temperature: 0, num_predict: 28 },
      },
    });
    const text = String(res?.json?.message?.content || "").replace(/\s+/g, " ").trim().replace(/^["']+|["']+$/g, "");
    if (text) return text.length > 90 ? text.slice(0, 87) + "..." : text;
  } catch {}
  return fallback;
}

export async function runLocalAide(input = {}) {
  const disabled = await getLocalAiDisabledReason();
  if (disabled) {
    return {
      isError: true,
      text: `Local AI disabled (${disabled}). Local models cannot be used and are not required right now—proceed directly on the cloud model.`,
    };
  }

  let rawCmdOut = "";
  let rawCmdCode = 0;
  let modeTag = "prompt";
  let prompt = String(input.prompt || "");
  const systemPrompt = String(input.systemPrompt || "");

  const rawUserPrompt = String(input.prompt || "").trim();
  const wantsDeepAnalysis = /\b(explain|analyze|why|fix|diagnose|compare|bugs?|review|audit|refactor|root\s+cause)\b/i.test(rawUserPrompt);
  const isCompactText = (txt) =>
    txt.length <= SHORT_CIRCUIT_MAX_CHARS && txt.split(/\r?\n/).length <= SHORT_CIRCUIT_MAX_LINES;

  const returnFastDirect = (mode, header, bodyText, summary) => {
    const outText = header ? `${header}\n${bodyText}` : bodyText;
    const outBytes = Buffer.byteLength(outText, "utf8");
    const rec = {
      ts: new Date().toISOString(),
      jobId: crypto.randomBytes(6).toString("hex"),
      slot: 0,
      sourceHost: getMachineName(),
      targetHost: "fast-direct",
      model: "fast-direct",
      mode,
      summary: summary.slice(0, 90),
      promptTokens: 0,
      completionTokens: 0,
      tokensPerSec: 0,
      durationMs: 1,
      cacheHit: false,
      status: "done",
    };
    writeLocalLogs(`fast-direct:${mode}`, "fast-direct", outBytes, outBytes, rec);
    return { isError: false, text: outText };
  };

  if (input.searchDir && input.pattern) {
    modeTag = "search";
    let searchOut = runLocalSearch(String(input.searchDir), String(input.pattern));
    if (!searchOut) searchOut = "(no matches)";
    if (searchOut === "(no matches)" || (!wantsDeepAnalysis && isCompactText(searchOut))) {
      return returnFastDirect(
        "search",
        `[fast-direct search: "${input.pattern}" in ${input.searchDir}]`,
        searchOut,
        `Fast search for '${input.pattern}'`
      );
    }
    if (searchOut.length > 24000) searchOut = searchOut.slice(0, 24000) + "\n...(truncated)";
    if (!prompt.trim()) prompt = `Summarize matches for pattern '${input.pattern}' concisely.`;
    prompt = `${prompt}\n\n=== SEARCH MATCHES (${input.pattern} in ${input.searchDir}) ===\n${searchOut}`;
  } else if (input.gitDiff) {
    modeTag = "diff";
    let diffOut = runLocalGitDiff(String(input.repoDir || "."), Boolean(input.staged));
    if (!diffOut) diffOut = "(no diff)";
    if (diffOut === "(no diff)" || (!wantsDeepAnalysis && !rawUserPrompt && isCompactText(diffOut))) {
      return returnFastDirect(
        "diff",
        `[fast-direct git diff${input.staged ? " --staged" : ""}]`,
        diffOut,
        "Fast git diff check"
      );
    }
    if (diffOut.length > 24000) diffOut = diffOut.slice(0, 24000) + "\n...(truncated)";
    if (!prompt.trim()) prompt = "Summarize and review this git diff concisely.";
    prompt = `${prompt}\n\n=== GIT DIFF ===\n${diffOut}`;
  } else if (input.command) {
    modeTag = "triage";
    const { code, out } = runLocalCommand(String(input.command), String(input.cwd || "."));
    rawCmdCode = code;
    rawCmdOut = out;
    if (code === 0 && !wantsDeepAnalysis && isCompactText(out)) {
      return returnFastDirect(
        "triage",
        `[fast-direct exit=0]`,
        out || "(no output)",
        `Fast command: ${String(input.command).replace(/\s+/g, " ").trim().slice(0, 65)}`
      );
    }
    let cmdOut = out;
    if (cmdOut.length > 24000) cmdOut = cmdOut.slice(0, 24000) + "\n...(truncated)";
    if (!prompt.trim()) prompt = `Triage this command output (exit code ${code}) concisely.`;
    prompt = `${prompt}\n\n=== COMMAND (${input.command}, exit=${code}) ===\n${cmdOut}`;
  }

  if (Array.isArray(input.files) && input.files.length > 0) {
    modeTag = "files";
    const blocks = [];
    let remainingChars = MAX_FILES_CHARS;
    for (const f of input.files) {
      const p = String(f || "").trim();
      if (!p) continue;
      if (!existsSync(p)) return { isError: true, text: `local-aide: file not found: ${p}` };
      if (remainingChars <= 500) {
        blocks.push(`=== FILE: ${p} ===\n...(omitted: combined ${Math.round(MAX_FILES_CHARS / 1024)}KB budget reached)`);
        continue;
      }
      const chunk = readFileBounded(p, remainingChars);
      remainingChars -= chunk.length;
      blocks.push(`=== FILE: ${p} ===\n${chunk}`);
    }
    if (blocks.length > 0) {
      let joined = blocks.join("\n\n");
      if (joined.length > MAX_FILES_CHARS + 2000) {
        joined = joined.slice(0, MAX_FILES_CHARS) + `\n...(truncated at ${Math.round(MAX_FILES_CHARS / 1024)}KB to keep latency bounded)`;
      }
      prompt = prompt.trim() ? `${prompt}\n\n${joined}` : joined;
    }
  }

  if (!prompt.trim()) return { isError: true, text: "local-aide: empty prompt" };

  if (input.modeOverride) modeTag = String(input.modeOverride);
  const model = getModelName();
  const promptBytes = Buffer.byteLength(prompt, "utf8");
  const jobId = crypto.randomBytes(6).toString("hex");
  const startedMs = Date.now();
  const taskSummary = getTaskSummary(prompt, modeTag);

  // Normalized SHA256 cache check (with 7-day TTL & LRU touch)
  const cacheHash = getPromptHash(model, systemPrompt, prompt);
  const cacheFile = join(CACHE_DIR, `${cacheHash}.txt`);
  const cacheMetaFile = join(CACHE_DIR, `${cacheHash}.meta.json`);
  if (existsSync(cacheFile)) {
    try {
      const st = statSync(cacheFile);
      if (Date.now() - st.mtimeMs > CACHE_TTL_MS) {
        try { unlinkSync(cacheFile); } catch {}
        try { if (existsSync(cacheMetaFile)) unlinkSync(cacheMetaFile); } catch {}
      } else {
        const cached = readFileSync(cacheFile, "utf8").trimEnd();
        if (cached) {
          try {
            const now = new Date();
            utimesSync(cacheFile, now, now);
            if (existsSync(cacheMetaFile)) utimesSync(cacheMetaFile, now, now);
          } catch {}
          let pTok = 0;
          let cTok = 0;
          let summary = taskSummary;
          if (existsSync(cacheMetaFile)) {
            try {
              const meta = JSON.parse(readFileSync(cacheMetaFile, "utf8"));
              pTok = Number(meta?.promptTokens || 0);
              cTok = Number(meta?.completionTokens || 0);
              if (meta?.summary) summary = String(meta.summary);
            } catch {}
          }
          const replyBytes = Buffer.byteLength(cached, "utf8");
          const rec = {
            ts: new Date().toISOString(),
            jobId,
            slot: 0,
            sourceHost: getMachineName(),
            targetHost: "cache",
            model,
            mode: modeTag,
            summary,
            promptTokens: pTok,
            completionTokens: cTok,
            tokensPerSec: 0,
            durationMs: Math.max(1, Date.now() - startedMs),
            cacheHit: true,
            status: "done",
          };
          writeLocalLogs(`cache-hit:${modeTag}`, "cache", promptBytes, replyBytes, rec);
          const ep = await resolveOllamaEndpoint();
          if (ep) sendTelemetry(ep, "/ingest/finish", rec);
          return { isError: false, text: cached };
        }
      }
    } catch {}
  }

  const endpoint = await resolveOllamaEndpoint();
  if (!endpoint) {
    recordLocalFailure("ServerPC Ollama unreachable", { immediateOpen: false });
    return {
      isError: true,
      text: "local-aide: ServerPC Ollama unreachable (checked localhost, LAN, and LOCAL_AIDE_URL). Proceed directly on the cloud model.",
    };
  }

  const envBudgetMs = Number(process.env.LOCAL_AIDE_TIMEOUT_MS || 0);
  const defaultBudgetMs = modeTag === "files" || modeTag === "write" || modeTag === "edit" ? 90000 : 60000;
  const totalBudgetMs = Math.max(5000, Math.min(95000, Number(input.timeoutMs || envBudgetMs || defaultBudgetMs)));
  const callDeadlineMs = startedMs + totalBudgetMs;

  const slotWaitMs = Math.min(SLOT_WAIT_MAX_MS, Math.max(2000, callDeadlineMs - Date.now() - 3000));
  const slot = await acquireSlot(slotWaitMs);
  if (!slot) {
    recordLocalFailure("all local-aide slots busy", { immediateOpen: false });
    return { isError: true, text: "local-aide: all 4 local-aide slots busy (failed fast after 12s) — proceed directly on the cloud model." };
  }

  const messages = [];
  if (systemPrompt.trim()) messages.push({ role: "system", content: systemPrompt });
  messages.push({ role: "user", content: prompt });
  const payload = {
    model,
    messages,
    stream: true,
    think: false,
    options: { temperature: 0, num_predict: Number(input.numPredict || 4096) },
  };

  sendTelemetry(endpoint, "/ingest/start", {
    ts: new Date().toISOString(),
    jobId,
    slot: slot.slotNum,
    sourceHost: getMachineName(),
    targetHost: endpoint.host,
    model,
    mode: modeTag,
    summary: taskSummary,
    status: "running",
  });

  const remainingMs = Math.max(4000, callDeadlineMs - Date.now());
  const envTtftMs = Number(process.env.LOCAL_AIDE_TTFT_MS || 0);
  const envIdleMs = Number(process.env.LOCAL_AIDE_IDLE_MS || 0);
  const ttftMs = Number(input.ttftMs || envTtftMs || (promptBytes > 40000 ? 35000 : 25000));
  const idleStreamMs = Number(input.idleStreamMs || envIdleMs || 15000);
  const genStart = Date.now();
  let res;
  try {
    res = await streamOllamaChat(endpoint, payload, {
      timeoutMs: remainingMs,
      ttftMs,
      idleStreamMs,
      onTick: (liveTps) => {
        sendTelemetry(endpoint, "/ingest/tick", {
          jobId,
          slot: slot.slotNum,
          sourceHost: getMachineName(),
          mode: modeTag,
          summary: taskSummary,
          tokensPerSec: liveTps,
        });
      },
    });
  } finally {
    releaseSlot(slot.slotPath);
  }

  const durationMs = Date.now() - genStart;
  if (!res.ok || !res.content) {
    recordLocalFailure(res.error || "empty completion", { immediateOpen: Boolean(res.timedOut) });
    if (modeTag === "triage") {
      const directOut = rawCmdOut.length > 8000
        ? rawCmdOut.slice(0, 8000) + "\n...(truncated)"
        : rawCmdOut;
      const fallbackRec = {
        ts: new Date().toISOString(),
        jobId,
        slot: slot.slotNum,
        sourceHost: getMachineName(),
        targetHost: endpoint.host,
        model: "triage-direct",
        mode: modeTag,
        summary: `${taskSummary} (direct fallback: ${res.error || "ollama unavailable"})`.slice(0, 90),
        promptTokens: 0,
        completionTokens: 0,
        tokensPerSec: 0,
        durationMs,
        cacheHit: false,
        status: "done",
      };
      writeLocalLogs(modeTag, endpoint.host, promptBytes, Buffer.byteLength(directOut, "utf8"), fallbackRec);
      sendTelemetry(endpoint, "/ingest/finish", fallbackRec);
      return {
        isError: false,
        text: `[triage-direct: Ollama unavailable (${res.error || "empty completion"}); returning raw output, exit=${rawCmdCode}]\n${directOut}`,
      };
    }
    const errRec = {
      ts: new Date().toISOString(),
      jobId,
      slot: slot.slotNum,
      sourceHost: getMachineName(),
      targetHost: endpoint.host,
      model,
      mode: modeTag,
      summary: taskSummary,
      promptTokens: 0,
      completionTokens: 0,
      tokensPerSec: 0,
      durationMs,
      cacheHit: false,
      status: "error",
    };
    writeLocalLogs(modeTag, endpoint.host, promptBytes, 0, errRec);
    sendTelemetry(endpoint, "/ingest/finish", errRec);
    return { isError: true, text: `local-aide: ${res.error || "empty completion"}` };
  }

  recordLocalSuccess();
  const pTok = res.promptTokens || 0;
  const cTok = res.completionTokens || 0;
  let tps = 0;
  if (res.evalDuration > 0 && cTok > 0) {
    tps = Math.round((cTok / (res.evalDuration / 1e9)) * 100) / 100;
  } else if (durationMs > 50 && cTok > 0) {
    tps = Math.round((cTok / (durationMs / 1000)) * 100) / 100;
  }

  const budgetLeftAfterGen = callDeadlineMs - Date.now();
  const plainSummary = input.summaryOverride
    ? String(input.summaryOverride).replace(/\s+/g, " ").trim().slice(0, 90)
    : (modeTag === "git"
      ? `Git commit & push: ${res.content.split(/\r?\n/)[0].replace(/^["'`]+|["'`]+$/g, "").trim()}`.slice(0, 90)
      : (budgetLeftAfterGen >= 15000
        ? await generatePlainSummary(endpoint, model, prompt, modeTag, taskSummary)
        : taskSummary));
  const rawReplyBytes = Buffer.byteLength(res.content, "utf8");
  const compactResult = input.noAutoCompact
    ? { compacted: false, text: res.content }
    : (callDeadlineMs - Date.now() >= 20000
      ? await compactLargeOutput(endpoint, model, res.content, jobId, { mode: modeTag })
      : (rawReplyBytes > COMPACT_THRESHOLD_BYTES
        ? {
            compacted: true,
            text: `${res.content.slice(0, 4000)}\n\n...(truncated due to time budget; full ${Math.round(rawReplyBytes / 1024)}KB response skipped secondary compaction)`,
          }
        : { compacted: false, text: res.content }));
  const finalContent = compactResult.text;
  const replyBytes = Buffer.byteLength(finalContent, "utf8");

  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(cacheFile, finalContent, "utf8");
    writeFileSync(cacheMetaFile, JSON.stringify({ promptTokens: pTok, completionTokens: cTok, summary: plainSummary }), "utf8");
    if (Date.now() - _lastCachePruneMs > CACHE_PRUNE_INTERVAL_MS) {
      _lastCachePruneMs = Date.now();
      pruneCacheLru();
    }
  } catch {}

  const doneRec = {
    ts: new Date().toISOString(),
    jobId,
    slot: slot.slotNum,
    sourceHost: getMachineName(),
    targetHost: endpoint.host,
    model,
    mode: modeTag,
    summary: plainSummary,
    promptTokens: pTok,
    completionTokens: cTok,
    tokensPerSec: tps,
    durationMs,
    cacheHit: false,
    status: "done",
  };
  writeLocalLogs(modeTag, endpoint.host, promptBytes, replyBytes, doneRec);
  sendTelemetry(endpoint, "/ingest/finish", doneRec);

  // Forward redacted training sample
  if (rawReplyBytes >= 40 && promptBytes <= 48000) {
    sendTelemetry(endpoint, "/ingest/sample", {
      ts: new Date().toISOString(),
      sourceHost: getMachineName(),
      mode: modeTag,
      model,
      system: redactTrainingText(systemPrompt),
      prompt: redactTrainingText(prompt),
      response: redactTrainingText(res.content),
      tps,
    });
  }

  return { isError: false, text: finalContent };
}
