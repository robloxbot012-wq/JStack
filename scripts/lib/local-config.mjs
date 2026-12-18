// Machine config boundary: parses jstack.local.json into a validated LocalConfig.
// Every key is required; nothing is defaulted. Unknown keys are rejected so typos surface.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const LOCAL_CONFIG_PATH = join(REPO_ROOT, "jstack.local.json");
export const HOST_IDS = Object.freeze(["antigravity", "cursor", "claude", "codex"]);

const str = (v) => typeof v === "string" && v.length > 0;
const port = (v) => Number.isInteger(v) && v > 0 && v < 65536;
const strList = (v) => Array.isArray(v) && v.length > 0 && v.every(str);

const SCHEMA = {
  node: str,
  python: str,
  localAide: {
    stateDir: str,
    model: str,
    lanHosts: strList,
    tailscaleHost: str,
    ports: { router: port, monitor: port, engine: port, canary: port },
    loraDir: str,
    sshKey: str,
    modelBlobsDir: str,
  },
  hosts: Object.fromEntries(HOST_IDS.map((id) => [id, { home: str }])),
};

function check(schema, value, path, errors) {
  if (typeof schema === "function") {
    if (!schema(value)) errors.push(`${path}: invalid value ${JSON.stringify(value)}`);
    return;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    errors.push(`${path || "<root>"}: expected object`);
    return;
  }
  for (const key of Object.keys(schema)) {
    const childPath = path ? `${path}.${key}` : key;
    if (!(key in value)) errors.push(`${childPath}: missing`);
    else check(schema[key], value[key], childPath, errors);
  }
  for (const key of Object.keys(value)) {
    if (!(key in schema)) errors.push(`${path ? `${path}.${key}` : key}: unknown key`);
  }
}

export function parseLocalConfig(raw, source = "jstack.local.json") {
  const errors = [];
  check(SCHEMA, raw, "", errors);
  if (errors.length) {
    throw new Error(`${source} is invalid:\n  ${errors.join("\n  ")}`);
  }
  return raw;
}

export function loadLocalConfig(path = LOCAL_CONFIG_PATH) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`Cannot read ${path} (copy jstack.example.json to jstack.local.json and fill in real values): ${err.message}`);
  }
  return parseLocalConfig(JSON.parse(text), path);
}
