import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  DEFAULT_METRICS_KEEP_LINES,
  DEFAULT_METRICS_MAX_BYTES,
} from "../core/types.mjs";
import { buildTelemetryEvent, summarizeTelemetryEvents } from "../core/telemetry.mjs";
import { atomicWriteFileSync } from "./config.mjs";

export { DEFAULT_METRICS_MAX_BYTES };

export function getMetricsLogPath(homeDir) {
  return join(homeDir, "logs", "metrics.jsonl");
}

function rotateOrTrimMetricsFile(logPath, keepLines = DEFAULT_METRICS_KEEP_LINES) {
  const archivePath = `${logPath}.1`;
  try {
    if (existsSync(archivePath)) {
      unlinkSync(archivePath);
    }
    renameSync(logPath, archivePath);
    return;
  } catch {
    // Windows lock fallback: atomic tail-trim so the log stays bounded even if .1 is locked.
    try {
      const content = readFileSync(logPath, "utf8");
      const lines = content.split(/\r?\n/).filter(Boolean);
      const kept = lines.slice(-keepLines).join("\n");
      atomicWriteFileSync(logPath, kept ? `${kept}\n` : "");
    } catch {
      // Fail-open
    }
  }
}

export function appendTelemetryEvent(homeDir, input, opts = {}) {
  try {
    if (!homeDir) return false;
    const logPath = getMetricsLogPath(homeDir);
    mkdirSync(dirname(logPath), { recursive: true });
    const maxBytes =
      Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
        ? opts.maxBytes
        : DEFAULT_METRICS_MAX_BYTES;
    const keepLines =
      Number.isFinite(opts.keepLines) && opts.keepLines > 0
        ? opts.keepLines
        : DEFAULT_METRICS_KEEP_LINES;

    const event = buildTelemetryEvent(input);
    const line = `${JSON.stringify(event)}\n`;

    if (existsSync(logPath)) {
      const size = statSync(logPath).size;
      if (size + Buffer.byteLength(line, "utf8") > maxBytes) {
        rotateOrTrimMetricsFile(logPath, keepLines);
      }
    }

    appendFileSync(logPath, line, "utf8");
    return true;
  } catch {
    return false;
  }
}

export function readTelemetryEvents(homeDir, opts = {}) {
  try {
    if (!homeDir) return [];
    const logPath = getMetricsLogPath(homeDir);
    if (!existsSync(logPath)) return [];
    const lines = readFileSync(logPath, "utf8").split(/\r?\n/).filter(Boolean);
    const limit = Number.isFinite(opts.limit) && opts.limit > 0 ? opts.limit : lines.length;
    const slice = limit < lines.length ? lines.slice(-limit) : lines;
    const out = [];
    for (const line of slice) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          out.push(parsed);
        }
      } catch {
        // Ignore partial/corrupted JSONL lines
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function readTelemetrySummary(homeDir, opts = {}) {
  const events = readTelemetryEvents(homeDir, opts);
  return summarizeTelemetryEvents(events, opts);
}
