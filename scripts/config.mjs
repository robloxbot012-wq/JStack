import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = resolve(__dirname, "..");

const DEFAULTS = {
  ollamaHosts: ["127.0.0.1"],
  ollamaPort: 11434,
  telemetryPort: 11435,
  model: "qwen2.5-coder:14b",
  maxSlots: 3,
  readGuardMaxLines: 150,
  readGuardRangeMaxLines: 120,
  quietHours: { enabled: false, start: "00:30", end: "06:00", utcOffsetHours: 0 },
};

export function loadConfig() {
  const cfgPath = join(ROOT_DIR, "config.json");
  if (!existsSync(cfgPath)) return DEFAULTS;
  try {
    const raw = JSON.parse(readFileSync(cfgPath, "utf8"));
    return {
      ...DEFAULTS,
      ...raw,
      ollamaHosts: Array.isArray(raw.ollamaHosts) && raw.ollamaHosts.length > 0 ? raw.ollamaHosts : DEFAULTS.ollamaHosts,
      quietHours: { ...DEFAULTS.quietHours, ...(raw.quietHours || {}) },
    };
  } catch {
    return DEFAULTS;
  }
}

export function isQuietHours(cfg) {
  const q = cfg?.quietHours;
  if (!q || !q.enabled) return false;
  const parseHm = (s, def) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ""));
    return m ? Number(m[1]) * 100 + Number(m[2]) : def;
  };
  const startHm = parseHm(q.start, 30);
  const endHm = parseHm(q.end, 600);
  const offsetHrs = Number(q.utcOffsetHours || 0);
  const local = new Date(Date.now() + offsetHrs * 3600 * 1000);
  const hm = local.getUTCHours() * 100 + local.getUTCMinutes();
  return startHm <= endHm ? (hm >= startHm && hm < endHm) : (hm >= startHm || hm < endHm);
}
