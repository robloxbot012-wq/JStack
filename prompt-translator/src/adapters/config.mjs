import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import os from "node:os";
import {
  DEFAULT_AUTO_APPLY_MAX_WORDS,
  DEFAULT_CB_COOLDOWN_MS,
  DEFAULT_CB_FAILURE_THRESHOLD,
  DEFAULT_CB_PROBE_LEASE_MS,
  DEFAULT_CONTEXT_BUDGET_MS,
  DEFAULT_CONTEXT_MAX_CHARS,
  DEFAULT_LAN_HOSTS,
  DEFAULT_METRICS_MAX_BYTES,
  DEFAULT_MIN_RETRY_BUDGET_MS,
  DEFAULT_MODEL,
  DEFAULT_MONITOR_PORT,
  DEFAULT_OLLAMA_PORT,
  DEFAULT_OLLAMA_TIMEOUT_MS,
  DEFAULT_PENDING_TTL_MS,
  SCHEMA_VERSION,
} from "../core/types.mjs";

const RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RETRY_DELAYS_MS = [10, 25, 50];

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

/**
 * Atomically write UTF-8 text via temp file + renameSync with Windows EPERM/EBUSY retry.
 * @param {string} targetPath
 * @param {string} content
 */
export function atomicWriteFileSync(targetPath, content) {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmpPath, content, "utf8");
    let lastErr = null;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        renameSync(tmpPath, targetPath);
        return;
      } catch (err) {
        lastErr = err;
        if (!RETRY_CODES.has(err?.code) || attempt === RETRY_DELAYS_MS.length) {
          throw err;
        }
        sleepSync(RETRY_DELAYS_MS[attempt]);
      }
    }
    if (lastErr) throw lastErr;
  } finally {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {}
  }
}

export function getPromptTranslatorHome() {
  if (process.env.PROMPT_TRANSLATOR_HOME) {
    return resolve(process.env.PROMPT_TRANSLATOR_HOME);
  }
  return join(os.homedir(), ".prompt-translator");
}

export function getConfigPath(homeDir = getPromptTranslatorHome()) {
  return join(homeDir, "config.json");
}

export function getDefaultUserConfig() {
  return {
    schemaVersion: SCHEMA_VERSION,
    enabled: true,
    model: null,
    hosts: null,
    ollamaPort: null,
    monitorPort: null,
    remoteUrl: null,
    remoteToken: null,
    localAideRoot: join(os.homedir(), "local-aide"),
    pendingTtlMs: DEFAULT_PENDING_TTL_MS,
    contextBudgetMs: DEFAULT_CONTEXT_BUDGET_MS,
    contextMaxChars: DEFAULT_CONTEXT_MAX_CHARS,
    ollamaTimeoutMs: DEFAULT_OLLAMA_TIMEOUT_MS,
    reviewMode: "never",
    autoApplyMaxWords: DEFAULT_AUTO_APPLY_MAX_WORDS,
    antigravityPauseStepType: "systemMessage",
    clipboardEnabled: true,
    circuitBreakerEnabled: true,
    cbFailureThreshold: DEFAULT_CB_FAILURE_THRESHOLD,
    cbCooldownMs: DEFAULT_CB_COOLDOWN_MS,
    cbProbeLeaseMs: DEFAULT_CB_PROBE_LEASE_MS,
    minRetryBudgetMs: DEFAULT_MIN_RETRY_BUDGET_MS,
    telemetryEnabled: true,
    metricsMaxBytes: DEFAULT_METRICS_MAX_BYTES,
    graphifyDeltaCommand: null,
    graphifyDeltaTimeoutMs: 3000,
  };
}

function parseEnvStringArray(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((p) => typeof p === "string" && p)) {
      return [...parsed];
    }
  } catch {}
  return null;
}

function readJsonOptional(filePath) {
  try {
    if (!filePath || !existsSync(filePath)) return {};
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Load merged runtime configuration across env, ~/.prompt-translator/config.json,
 * optional C:\Users\Jaydon\local-aide\config.json, and built-in defaults.
 * @param {{ homeDir?: string }} [opts]
 */
export function loadRuntimeConfig(opts = {}) {
  const homeDir = opts.homeDir || getPromptTranslatorHome();
  const cfgPath = getConfigPath(homeDir);
  const defaults = getDefaultUserConfig();
  const userCfg = readJsonOptional(cfgPath);

  const localAideRoot = String(
    process.env.PROMPT_TRANSLATOR_LOCAL_AIDE_ROOT ||
      userCfg.localAideRoot ||
      defaults.localAideRoot
  ).trim();

  const localAideCfg = localAideRoot
    ? readJsonOptional(join(localAideRoot, "config.json"))
    : {};

  const enabled =
    process.env.PROMPT_TRANSLATOR_DISABLED === "1" ||
    process.env.PROMPT_TRANSLATOR_ENABLED === "0"
      ? false
      : userCfg.enabled !== false;

  const model =
    String(
      process.env.PROMPT_TRANSLATOR_MODEL ||
        userCfg.model ||
        process.env.LOCAL_AIDE_MODEL ||
        localAideCfg.model ||
        DEFAULT_MODEL
    ).trim() || DEFAULT_MODEL;

  let hosts;
  if (Array.isArray(userCfg.hosts)) {
    hosts = userCfg.hosts.map((h) => String(h || "").trim()).filter(Boolean);
  } else {
    hosts = [];
    if (Array.isArray(localAideCfg.hosts)) {
      for (const h of localAideCfg.hosts) {
        const s = String(h || "").trim();
        if (s && !hosts.includes(s)) hosts.push(s);
      }
    }
    for (const h of DEFAULT_LAN_HOSTS) {
      if (!hosts.includes(h)) hosts.push(h);
    }
  }

  const ollamaPort = Number(
    userCfg.ollamaPort ?? localAideCfg.ollamaPort ?? DEFAULT_OLLAMA_PORT
  );
  const monitorPort = Number(
    userCfg.monitorPort ?? localAideCfg.monitorPort ?? DEFAULT_MONITOR_PORT
  );

  const rawRemoteUrl = String(
    process.env.PROMPT_TRANSLATOR_OLLAMA_URL ||
      process.env.LOCAL_AIDE_URL ||
      userCfg.remoteUrl ||
      localAideCfg.remoteUrl ||
      ""
  )
    .trim()
    .replace(/\/+$/, "");
  const remoteToken = String(
    process.env.LOCAL_AIDE_TOKEN || userCfg.remoteToken || localAideCfg.remoteToken || ""
  ).trim();
  const remote =
    rawRemoteUrl && /^https?:\/\//i.test(rawRemoteUrl)
      ? { url: rawRemoteUrl, token: remoteToken }
      : null;

  const explicitMode = String(process.env.PROMPT_TRANSLATOR_MODE || userCfg.mode || "")
    .trim()
    .toLowerCase();
  const isCloud =
    explicitMode === "cloud" ||
    process.env.CURSOR_CLOUD_AGENT === "1" ||
    Boolean(process.env.CURSOR_AGENT_ID) ||
    Boolean(process.env.CURSOR_CLOUD) ||
    process.env.CODESPACES === "true" ||
    process.env.GITHUB_CODESPACES === "true";

  return {
    homeDir,
    configPath: cfgPath,
    localAideRoot,
    enabled,
    isCloud,
    model,
    hosts,
    ollamaPort: Number.isFinite(ollamaPort) && ollamaPort > 0 ? ollamaPort : DEFAULT_OLLAMA_PORT,
    monitorPort: Number.isFinite(monitorPort) && monitorPort > 0 ? monitorPort : DEFAULT_MONITOR_PORT,
    remote,
    directOllamaUrl: process.env.PROMPT_TRANSLATOR_OLLAMA_URL
      ? String(process.env.PROMPT_TRANSLATOR_OLLAMA_URL).trim().replace(/\/+$/, "")
      : null,
    pendingTtlMs:
      Number(userCfg.pendingTtlMs) > 0 ? Number(userCfg.pendingTtlMs) : DEFAULT_PENDING_TTL_MS,
    contextBudgetMs:
      Number(userCfg.contextBudgetMs) > 0
        ? Number(userCfg.contextBudgetMs)
        : DEFAULT_CONTEXT_BUDGET_MS,
    contextMaxChars:
      Number(userCfg.contextMaxChars) > 0
        ? Number(userCfg.contextMaxChars)
        : DEFAULT_CONTEXT_MAX_CHARS,
    ollamaTimeoutMs:
      Number(userCfg.ollamaTimeoutMs) > 0
        ? Number(userCfg.ollamaTimeoutMs)
        : DEFAULT_OLLAMA_TIMEOUT_MS,
    reviewMode:
      userCfg.reviewMode === "always" || userCfg.reviewMode === "auto"
        ? userCfg.reviewMode
        : "never",
    autoApplyMaxWords:
      Number(userCfg.autoApplyMaxWords) > 0
        ? Number(userCfg.autoApplyMaxWords)
        : DEFAULT_AUTO_APPLY_MAX_WORDS,
    antigravityPauseStepType:
      userCfg.antigravityPauseStepType === "errorMessage" ? "errorMessage" : "systemMessage",
    clipboardEnabled: userCfg.clipboardEnabled !== false,
    circuitBreakerEnabled:
      process.env.PROMPT_TRANSLATOR_DISABLE_CIRCUIT_BREAKER === "1"
        ? false
        : userCfg.circuitBreakerEnabled !== false,
    cbFailureThreshold:
      Number(userCfg.cbFailureThreshold) > 0
        ? Math.floor(Number(userCfg.cbFailureThreshold))
        : DEFAULT_CB_FAILURE_THRESHOLD,
    cbCooldownMs:
      Number(userCfg.cbCooldownMs) >= 1000
        ? Number(userCfg.cbCooldownMs)
        : DEFAULT_CB_COOLDOWN_MS,
    cbProbeLeaseMs:
      Number(userCfg.cbProbeLeaseMs) >= 1000
        ? Number(userCfg.cbProbeLeaseMs)
        : DEFAULT_CB_PROBE_LEASE_MS,
    minRetryBudgetMs:
      Number(userCfg.minRetryBudgetMs) >= 500
        ? Number(userCfg.minRetryBudgetMs)
        : DEFAULT_MIN_RETRY_BUDGET_MS,
    telemetryEnabled:
      process.env.PROMPT_TRANSLATOR_DISABLE_TELEMETRY === "1"
        ? false
        : userCfg.telemetryEnabled !== false,
    metricsMaxBytes:
      Number(userCfg.metricsMaxBytes) >= 4096
        ? Number(userCfg.metricsMaxBytes)
        : DEFAULT_METRICS_MAX_BYTES,
    graphifyDeltaCommand:
      parseEnvStringArray(process.env.PROMPT_TRANSLATOR_GRAPHIFY_DELTA_CMD) ||
      (Array.isArray(userCfg.graphifyDeltaCommand) &&
      userCfg.graphifyDeltaCommand.length > 0 &&
      userCfg.graphifyDeltaCommand.every((part) => typeof part === "string" && part)
        ? [...userCfg.graphifyDeltaCommand]
        : null),
    graphifyDeltaTimeoutMs:
      Number(userCfg.graphifyDeltaTimeoutMs) >= 200 ? Number(userCfg.graphifyDeltaTimeoutMs) : 3000,
    userConfigRaw: { ...defaults, ...userCfg },
  };
}

/**
 * Validate runtime config fields for doctor diagnostics.
 * @param {ReturnType<typeof loadRuntimeConfig>} cfg
 * @returns {{ ok: boolean, errors: string[], warnings: string[] }}
 */
export function validateRuntimeConfig(cfg) {
  const errors = [];
  const warnings = [];
  if (!cfg || typeof cfg !== "object") {
    return { ok: false, errors: ["Runtime config is missing"], warnings };
  }
  if (!cfg.model || typeof cfg.model !== "string") {
    errors.push("Missing model name");
  }
  if (!Array.isArray(cfg.hosts) || (cfg.hosts.length === 0 && !cfg.directOllamaUrl && !cfg.remote)) {
    errors.push("No Ollama hosts, directOllamaUrl, or remote gateway configured");
  }
  if (!Number.isFinite(cfg.ollamaTimeoutMs) || cfg.ollamaTimeoutMs < 2000) {
    errors.push(`ollamaTimeoutMs is too low (${cfg.ollamaTimeoutMs})`);
  } else if (cfg.ollamaTimeoutMs > 33_000) {
    warnings.push(`ollamaTimeoutMs (${cfg.ollamaTimeoutMs}ms) is close to or above the 35s hook timeout`);
  }
  if (cfg.configPath && existsSync(cfg.configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cfg.configPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        errors.push(`Config file is not a JSON object: ${cfg.configPath}`);
      }
    } catch (err) {
      errors.push(`Config file contains invalid JSON: ${err?.message || String(err)}`);
    }
  }
  return { ok: errors.length === 0, errors, warnings };
}

/**
 * Update specific fields in ~/.prompt-translator/config.json atomically.
 * @param {object} patch
 * @param {{ homeDir?: string }} [opts]
 */
export function updateUserConfig(patch, opts = {}) {
  const homeDir = opts.homeDir || getPromptTranslatorHome();
  const cfgPath = getConfigPath(homeDir);
  const current = { ...getDefaultUserConfig(), ...readJsonOptional(cfgPath) };
  const next = { ...current, ...patch, schemaVersion: SCHEMA_VERSION };
  atomicWriteFileSync(cfgPath, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/**
 * Append a redacted diagnostic error line to logs/last-errors.jsonl (capped at 100KB).
 * @param {string} homeDir
 * @param {object} entry
 */
export function appendErrorLog(homeDir, entry) {
  try {
    const logsDir = join(homeDir, "logs");
    const logPath = join(logsDir, "last-errors.jsonl");
    mkdirSync(logsDir, { recursive: true });
    const line = `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`;
    let existing = "";
    if (existsSync(logPath)) {
      existing = readFileSync(logPath, "utf8");
      if (Buffer.byteLength(existing, "utf8") > 90 * 1024) {
        const lines = existing.split(/\r?\n/).filter(Boolean);
        existing = `${lines.slice(-100).join("\n")}\n`;
      }
    }
    writeFileSync(logPath, existing + line, "utf8");
  } catch {}
}
