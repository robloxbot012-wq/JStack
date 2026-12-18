// hosts.json boundary: load, validate, and derive per-host hook entries.
// Matchers are derived from tool classes here; hosts.json never holds a hand-written matcher.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HOST_IDS, REPO_ROOT } from "./local-config.mjs";

export const HOSTS_PATH = join(REPO_ROOT, "hosts.json");
export const LOGICAL_EVENTS = Object.freeze(["session_start", "turn_start", "pre_tool", "post_tool", "subagent_start", "file_edit"]);
export const TOOL_CLASSES = Object.freeze(["read", "edit", "shell", "grep", "glob", "subagent", "mcp_any", "mcp_local", "mcp_local_execute", "mcp_local_analyze", "mcp_local_agent"]);
export const PLACEHOLDERS = Object.freeze(["ASK_TOOL", "TODO_TOOL", "SUBAGENT_TOOL", "FOCUS_TOOL", "BG_FLAG"]);
export const FIDELITY = Object.freeze(["identical", "close", "impossible"]);
// Interpreter flags per runtime: python runs with -S (skip site) like today's hooks.
export const RUNTIME_FLAGS = Object.freeze({ node: [], python: ["-S"] });

function validate(doc) {
  const errors = [];
  const hostById = new Map();
  for (const host of doc.hosts ?? []) {
    if (!HOST_IDS.includes(host.id)) errors.push(`hosts: unknown host id ${host.id}`);
    hostById.set(host.id, host);
    for (const ev of LOGICAL_EVENTS) {
      if (!(ev in (host.events ?? {}))) errors.push(`${host.id}.events.${ev}: missing (use null if unsupported)`);
    }
    for (const cls of TOOL_CLASSES) {
      if (!Array.isArray(host.tools?.[cls])) errors.push(`${host.id}.tools.${cls}: missing array`);
    }
    for (const ph of PLACEHOLDERS) {
      const p = host.placeholders?.[ph];
      if (!p || typeof p.fallback !== "string" || typeof p.verified !== "boolean" || !("value" in p)) {
        errors.push(`${host.id}.placeholders.${ph}: needs value, fallback, verified`);
      }
    }
    for (const [id, f] of Object.entries(host.features ?? {})) {
      if (!FIDELITY.includes(f.fidelity) || typeof f.via !== "string" || typeof f.source !== "string" || typeof f.verified !== "boolean") {
        errors.push(`${host.id}.features.${id}: needs fidelity, via, source, verified`);
      }
    }
  }
  for (const id of HOST_IDS) if (!hostById.has(id)) errors.push(`hosts: missing ${id}`);
  const featureKeys = (h) => Object.keys(h.features ?? {}).sort().join(",");
  const first = doc.hosts?.[0];
  for (const host of doc.hosts ?? []) {
    if (first && featureKeys(host) !== featureKeys(first)) errors.push(`${host.id}.features: keys differ from ${first.id}`);
  }

  const seen = new Set();
  for (const b of doc.hooks ?? []) {
    if (seen.has(b.id)) errors.push(`hooks.${b.id}: duplicate id`);
    seen.add(b.id);
    if (!LOGICAL_EVENTS.includes(b.event)) errors.push(`hooks.${b.id}.event: unknown ${b.event}`);
    if (!(b.runtime in RUNTIME_FLAGS)) errors.push(`hooks.${b.id}.runtime: unknown ${b.runtime}`);
    if (typeof b.script !== "string" || !Array.isArray(b.args) || !Number.isInteger(b.timeout)) {
      errors.push(`hooks.${b.id}: needs script, args[], integer timeout`);
    }
    for (const cls of b.tools ?? []) if (!TOOL_CLASSES.includes(cls)) errors.push(`hooks.${b.id}.tools: unknown class ${cls}`);
    for (const hostId of b.hosts ?? []) {
      const host = hostById.get(hostId);
      if (!host) {
        errors.push(`hooks.${b.id}.hosts: unknown host ${hostId}`);
        continue;
      }
      if (!host.events?.[b.event]) errors.push(`hooks.${b.id}: ${hostId} has no native event for ${b.event}`);
      if (b.tools && deriveMatcher(host, b.tools) === null) errors.push(`hooks.${b.id}: ${hostId} has no tools for ${b.tools.join(",")}`);
    }
  }
  if (errors.length) throw new Error(`hosts.json is invalid:\n  ${errors.join("\n  ")}`);
  return doc;
}

export function loadHosts(path = HOSTS_PATH) {
  return validate(JSON.parse(readFileSync(path, "utf8")));
}

export function deriveMatcher(host, toolClasses) {
  const names = [...new Set(toolClasses.flatMap((cls) => host.tools[cls]))];
  return names.length ? `^(${names.join("|")})$` : null;
}

// Host-neutral hook entries for one host: what an installer renders into that host's hook file.
export function hookEntriesFor(doc, hostId) {
  const host = doc.hosts.find((h) => h.id === hostId);
  return doc.hooks
    .filter((b) => b.hosts.includes(hostId))
    .map((b) => {
      const nativeEvent = host.events[b.event];
      return {
        id: b.id,
        event: b.event,
        nativeEvent,
        matcher: b.tools ? deriveMatcher(host, b.tools) : null,
        runtime: b.runtime,
        runtimeFlags: RUNTIME_FLAGS[b.runtime],
        script: b.script,
        args: b.args.map((a) => a.replaceAll("{host}", hostId).replaceAll("{event}", nativeEvent)),
        timeout: b.timeout,
      };
    });
}
