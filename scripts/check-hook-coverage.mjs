#!/usr/bin/env node
// Proves hosts.json represents every hook in the live Antigravity + Cursor configs.
// For each live hook entry it finds the rendered binding with the same host, native event and
// script, checks the live matcher's tool names are covered, and reports arg/timeout drift.
// Exit 1 if any live hook is unrepresented or under-matched.
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { hookEntriesFor, loadHosts } from "./lib/hosts.mjs";
import { loadLocalConfig } from "./lib/local-config.mjs";

const cfg = loadLocalConfig();
const doc = loadHosts();
const agHome = cfg.hosts.antigravity.home;
const LIVE = [
  ["antigravity", join(agHome, "config/plugins/migrated-settings/hooks.json")],
  ["antigravity", join(agHome, "config/plugins/auto-graphify/hooks.json")],
  ["antigravity", join(agHome, "config/plugins/prompt-translator/hooks.json")],
  ["cursor", join(cfg.hosts.cursor.home, "hooks.json")],
];

function tokenize(cmd) {
  return [...cmd.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
}

const scriptKey = (p) => `${basename(dirname(p.replaceAll("\\", "/")))}/${basename(p.replaceAll("\\", "/"))}`;

function parseCommand(command) {
  const toks = tokenize(command);
  const i = toks.findIndex((t) => /\.(mjs|py)$/i.test(t));
  return { script: scriptKey(toks[i]), args: toks.slice(i + 1) };
}

function liveEntries(hostId, path) {
  const json = JSON.parse(readFileSync(path, "utf8"));
  const out = [];
  const push = (event, matcher, h) => out.push({ hostId, path, event, matcher: matcher ?? null, timeout: h.timeout, ...parseCommand(h.command) });
  if (hostId === "cursor") {
    for (const [event, list] of Object.entries(json.hooks)) for (const h of list) push(event, h.matcher, h);
    return out;
  }
  for (const plugin of Object.values(json)) {
    for (const [event, list] of Object.entries(plugin)) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (item.hooks) for (const h of item.hooks) push(event, item.matcher, h);
        else push(event, item.matcher, item);
      }
    }
  }
  return out;
}

// Known tool-name universe per host: literal native names plus the local-aide MCP tools under
// every MCP naming form the host might use. A live matcher is covered when every name in this
// universe that it matches is also matched by a rendered matcher.
const LOCAL_MCP_TOOLS = ["local_analyze", "local_execute", "local_agent"];
function universe(host) {
  const literals = Object.entries(host.tools)
    .filter(([k]) => k !== "mcpPrefix")
    .flatMap(([, names]) => names)
    .filter((n) => /^[\w:-]+$/.test(n));
  const prefix = host.tools.mcpPrefix;
  // An empty mcpPrefix means the host's MCP naming is unknown, so try every plausible form.
  const forms = prefix ? [prefix] : ["", "MCP:", "mcp_local-aide_"];
  const mcp = LOCAL_MCP_TOOLS.flatMap((t) => forms.map((f) => `${f}${t}`));
  return [...new Set([...literals, ...mcp])];
}

function uncoveredNames(host, liveMatcher, renderedMatchers) {
  const live = new RegExp(liveMatcher);
  const rendered = renderedMatchers.map((m) => new RegExp(m));
  return universe(host).filter((n) => live.test(n) && !rendered.some((r) => r.test(n)));
}

let failures = 0;
const matched = new Set();
for (const [hostId, path] of LIVE) {
  if (!existsSync(path)) {
    console.log(`SKIP ${path} (not present)`);
    continue;
  }
  for (const live of liveEntries(hostId, path)) {
    const candidates = hookEntriesFor(doc, hostId).filter(
      (r) => r.nativeEvent === live.event && scriptKey(r.script) === live.script,
    );
    const label = `${hostId} ${live.event} ${live.script}${live.matcher ? ` [${live.matcher}]` : ""}`;
    if (!candidates.length) {
      failures += 1;
      console.log(`MISSING  ${label}`);
      continue;
    }
    const renderedMatchers = candidates.map((c) => c.matcher).filter(Boolean);
    const host = doc.hosts.find((h) => h.id === hostId);
    const missingToks = live.matcher ? uncoveredNames(host, live.matcher, renderedMatchers) : [];
    const argsMatch = candidates.find((c) => c.args.join(" ") === live.args.join(" "));
    candidates.forEach((c) => matched.add(`${hostId}:${c.id}`));
    const notes = [];
    if (!argsMatch) notes.push(`args live=[${live.args.join(" ")}] rendered=[${candidates.map((c) => c.args.join(" ")).join(" | ")}]`);
    if (!candidates.some((c) => c.timeout === live.timeout)) notes.push(`timeout live=${live.timeout} rendered=${candidates.map((c) => c.timeout).join("/")}`);
    if (missingToks.length) {
      failures += 1;
      console.log(`UNDER    ${label} uncovered: ${missingToks.join(", ")}`);
    } else {
      console.log(`OK       ${label} -> ${candidates.map((c) => c.id).join(" + ")}${notes.length ? `  (${notes.join("; ")})` : ""}`);
    }
  }
}
for (const hostId of ["antigravity", "cursor"]) {
  for (const r of hookEntriesFor(doc, hostId)) {
    if (!matched.has(`${hostId}:${r.id}`)) console.log(`NEW      ${hostId} ${r.nativeEvent} ${r.id} (not in live config)`);
  }
}
console.log(failures ? `${failures} live hook(s) not represented` : "all live hooks represented in hosts.json");
process.exitCode = failures ? 1 : 0;
