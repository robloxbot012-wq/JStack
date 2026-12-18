// Pure rendering and linting for J-Stack multi-host installs.
// Converts host-neutral skills, rules, agents, hooks, and MCP specs into per-host artifacts.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { hookEntriesFor } from "./hosts.mjs";

export const RULES = Object.freeze([
  {
    id: "auto-graphify",
    file: "auto-graphify.md",
    description: "Shared auto-updating codebase graph (Auto-Graphify) always-on instructions.",
    hosts: ["antigravity", "cursor", "claude", "codex"],
  },
  {
    id: "dual-output-bro",
    file: "dual-output-bro.md",
    description: "Require Plain (/bro) version on top plus Full Technical version for EVERY user question and EVERY plan.",
    hosts: ["antigravity", "cursor", "claude", "codex"],
  },
  {
    id: "local-aide",
    file: "local-aide.md",
    description: "Local qwen4 token-saver (when local-aide MCP is connected) and cross-mode token hygiene. /local-aide opts out.",
    hosts: ["antigravity", "cursor", "claude", "codex"],
  },
  {
    id: "no-false-data",
    file: "no-false-data.md",
    description: "Never output false, fabricated, or inaccurate data in any code or output unless explicitly requested.",
    hosts: ["antigravity", "cursor", "claude", "codex"],
  },
  {
    id: "prompt-translator",
    file: "prompt-translator.md",
    description: "Read the clarified prompt and Auto-Graphify delta from prompt-translator in Cursor before answering a new user prompt.",
    hosts: ["cursor"],
  },
]);

export const FORBIDDEN_TOOLS_BY_HOST = Object.freeze({
  antigravity: /\b(AskQuestion|AskUserQuestion|TodoWrite|run_in_background)\b/g,
  cursor: /\b(ask_question|update_steps|invoke_subagent|update_focus|AskUserQuestion)\b/g,
  claude: /\b(ask_question|update_steps|invoke_subagent|update_focus|AskQuestion)\b/g,
  codex: /\b(ask_question|update_steps|invoke_subagent|update_focus|AskQuestion|AskUserQuestion|TodoWrite|run_in_background)\b/g,
});

const UNRENDERED_PLACEHOLDER_RX = /\{\{[^}\n]+\}\}/g;
const TEXT_RENDER_EXTS = new Set([".md", ".mdc", ".txt"]);

const JSTACK_HOOK_MARKERS = [
  "guard-read-hook.mjs",
  "guard-write-hook.mjs",
  "guard-swarm-hook.mjs",
  "guard-command-hook.mjs",
  "track-local-call.mjs",
  "post-compress-hook.mjs",
  "hook_fastpath.py",
  "--auto-graphify-hook",
  "hook-cursor.mjs",
  "hook-claude.mjs",
  "hook-antigravity.mjs",
  "--prompt-translator-hook",
];

export function resolveDestPath(template, home) {
  return resolve(String(template).replaceAll("{home}", home));
}

export function buildPlaceholderMap(host, localCfg, repoRoot) {
  const map = {};
  for (const [key, spec] of Object.entries(host.placeholders)) {
    map[key] = spec.value !== null && spec.value !== undefined ? `\`${spec.value}\`` : spec.fallback;
  }
  map.PYTHON_EXE = localCfg.python;
  map.NODE_EXE = localCfg.node;
  map.JSTACK_ROOT = repoRoot;
  map.LOCAL_AIDE_STATE_DIR = localCfg.localAide.stateDir;
  return map;
}

export function renderTemplate(text, placeholderMap) {
  let out = text.replace(/\r\n/g, "\n");
  for (const [key, val] of Object.entries(placeholderMap)) {
    out = out.replaceAll(`{{${key}}}`, val);
  }
  return out;
}

export function lintRenderedContent(hostId, label, text) {
  const violations = [];
  const unresolved = text.match(UNRENDERED_PLACEHOLDER_RX);
  if (unresolved) {
    violations.push(`${label}: unrendered placeholder(s): ${[...new Set(unresolved)].join(", ")}`);
  }
  const forbiddenRx = FORBIDDEN_TOOLS_BY_HOST[hostId];
  if (forbiddenRx) {
    const matches = text.match(forbiddenRx);
    if (matches) {
      violations.push(`${label}: foreign tool name(s) for ${hostId}: ${[...new Set(matches)].join(", ")}`);
    }
  }
  return violations;
}

export function quoteCommandArg(arg) {
  const s = String(arg);
  if (s.length === 0) return '""';
  if (/[\s"]/.test(s)) return `"${s.replaceAll('"', '\\"')}"`;
  return s;
}

export function formatHookCommand(entry, localCfg, repoRoot) {
  const exe = entry.runtime === "python" ? localCfg.python : localCfg.node;
  const scriptPath = join(repoRoot, entry.script);
  return [exe, ...entry.runtimeFlags, scriptPath, ...entry.args].map(quoteCommandArg).join(" ");
}

export function isJstackHookCommand(command) {
  const s = String(command || "");
  return JSTACK_HOOK_MARKERS.some((m) => s.includes(m));
}

export function isJstackClaudeHookGroup(group) {
  if (!group || typeof group !== "object") return false;
  if (!Array.isArray(group.hooks) || group.hooks.length === 0) return false;
  return group.hooks.every((h) => isJstackHookCommand(h?.command));
}

export function tomlEscapeBasic(str) {
  return String(str)
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\b", "\\b")
    .replaceAll("\t", "\\t")
    .replaceAll("\n", "\\n")
    .replaceAll("\f", "\\f")
    .replaceAll("\r", "\\r");
}

export function tomlString(str) {
  return `"${tomlEscapeBasic(str)}"`;
}

export function tomlMultilineBasic(str) {
  let s = String(str).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  s = s.replaceAll("\\", "\\\\");
  // Escape any run of 3+ quotes so it never closes the multiline delimiter early.
  s = s.replace(/"{3,}/g, (run) => run.split("").map(() => '\\"').join(""));
  // Escape trailing quote(s) so they don't merge into the closing """.
  s = s.replace(/"{1,2}$/, (run) => run.split("").map(() => '\\"').join(""));
  return `"""\n${s}\n"""`;
}

export function parseFrontmatter(mdText) {
  const normalized = mdText.replace(/\r\n/g, "\n");
  const m = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: normalized.trim() };
  const meta = {};
  for (const line of m[1].split("\n")) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    meta[key] = val;
  }
  return { meta, body: m[2].replace(/^\n+/, "") };
}

function walkDirRelative(rootDir, prefix = "") {
  const out = [];
  const entries = readdirSync(prefix ? join(rootDir, prefix) : rootDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    const rel = prefix ? join(prefix, e.name) : e.name;
    if (e.isDirectory()) out.push(...walkDirRelative(rootDir, rel));
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

export function listSkillNames(repoRoot) {
  const skillsRoot = join(repoRoot, "skills");
  return readdirSync(skillsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(skillsRoot, d.name, "SKILL.md")))
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b));
}

export function renderSkills(host, placeholderMap, repoRoot) {
  const skillsRoot = join(repoRoot, "skills");
  const skillNames = listSkillNames(repoRoot);
  const files = [];
  const violations = [];
  for (const name of skillNames) {
    const skillDir = join(skillsRoot, name);
    for (const rel of walkDirRelative(skillDir)) {
      const abs = join(skillDir, rel);
      const isText = TEXT_RENDER_EXTS.has(extname(rel).toLowerCase());
      if (isText) {
        const rendered = renderTemplate(readFileSync(abs, "utf8"), placeholderMap);
        violations.push(...lintRenderedContent(host.id, `skills/${name}/${rel.replaceAll("\\", "/")}`, rendered));
        files.push({ skill: name, relPath: join(name, rel), content: rendered, isText: true });
      } else {
        files.push({ skill: name, relPath: join(name, rel), content: readFileSync(abs), isText: false });
      }
    }
  }
  return { skillNames, files, violations };
}

export function renderRules(host, placeholderMap, repoRoot) {
  const active = RULES.filter((r) => r.hosts.includes(host.id));
  const violations = [];
  const renderedItems = active.map((r) => {
    const raw = readFileSync(join(repoRoot, "rules", r.file), "utf8");
    const body = renderTemplate(raw, placeholderMap).trimEnd() + "\n";
    violations.push(...lintRenderedContent(host.id, `rules/${r.file}`, body));
    return { ...r, body };
  });

  if (host.dest.rules.kind === "dir-md") {
    return {
      kind: "dir-md",
      files: renderedItems.map((r) => ({ filename: r.file, content: r.body })),
      violations,
    };
  }
  if (host.dest.rules.kind === "dir-mdc") {
    return {
      kind: "dir-mdc",
      files: renderedItems.map((r) => ({
        filename: `${r.id}.mdc`,
        content: `---\ndescription: ${r.description}\nalwaysApply: true\n---\n\n${r.body}`,
      })),
      violations,
    };
  }
  const blockBody = renderedItems.map((r) => r.body.trimEnd()).join("\n\n---\n\n");
  return { kind: "block", blockBody, count: renderedItems.length, violations };
}

export function renderAgents(host, placeholderMap, repoRoot) {
  const agentsDir = join(repoRoot, "agents");
  const agentFiles = readdirSync(agentsDir)
    .filter((f) => f.endsWith(".md"))
    .sort((a, b) => a.localeCompare(b));
  const files = [];
  const violations = [];

  for (const filename of agentFiles) {
    const raw = readFileSync(join(agentsDir, filename), "utf8");
    const renderedMd = renderTemplate(raw, placeholderMap).trimEnd() + "\n";
    violations.push(...lintRenderedContent(host.id, `agents/${filename}`, renderedMd));
    if (host.dest.agentFormat === "toml") {
      const { meta, body } = parseFrontmatter(renderedMd);
      const name = meta.name || filename.replace(/\.md$/, "");
      const description = meta.description || "";
      const toml = [
        `name = ${tomlString(name)}`,
        `description = ${tomlString(description)}`,
        `developer_instructions = ${tomlMultilineBasic(body.trimEnd())}`,
        "",
      ].join("\n");
      files.push({ filename: `${name}.toml`, content: toml });
    } else {
      files.push({ filename, content: renderedMd });
    }
  }
  return { files, violations };
}

export function renderHooks(hostsDoc, host, localCfg, repoRoot) {
  const entries = hookEntriesFor(hostsDoc, host.id);
  const kind = host.dest.hooks.kind;

  if (kind === "antigravity-plugin") {
    const out = {};
    for (const e of entries) {
      const cmdObj = { type: "command", command: formatHookCommand(e, localCfg, repoRoot), timeout: e.timeout };
      out[e.id] = {
        enabled: true,
        [e.nativeEvent]: [e.matcher ? { matcher: e.matcher, hooks: [cmdObj] } : cmdObj],
      };
    }
    return out;
  }

  if (kind === "cursor") {
    const hooks = {};
    for (const e of entries) {
      if (!hooks[e.nativeEvent]) hooks[e.nativeEvent] = [];
      const item = { command: formatHookCommand(e, localCfg, repoRoot) };
      if (e.matcher) item.matcher = e.matcher;
      item.timeout = e.timeout;
      hooks[e.nativeEvent].push(item);
    }
    return { version: 1, hooks };
  }

  if (kind === "claude-settings") {
    const hooks = {};
    for (const e of entries) {
      if (!hooks[e.nativeEvent]) hooks[e.nativeEvent] = [];
      const group = {};
      if (e.matcher) group.matcher = e.matcher;
      group.hooks = [{ type: "command", command: formatHookCommand(e, localCfg, repoRoot), timeout: e.timeout }];
      hooks[e.nativeEvent].push(group);
    }
    return hooks;
  }

  if (kind === "codex") {
    const hooks = {};
    for (const e of entries) {
      if (!hooks[e.nativeEvent]) hooks[e.nativeEvent] = [];
      const cmd = formatHookCommand(e, localCfg, repoRoot);
      const group = {};
      if (e.matcher) group.matcher = e.matcher;
      group.hooks = [{ type: "command", command: cmd, commandWindows: cmd, timeout: e.timeout }];
      hooks[e.nativeEvent].push(group);
    }
    return { hooks };
  }

  throw new Error(`Unsupported hooks kind: ${kind}`);
}

export function mergeCursorHooks(existing, rendered) {
  const base = existing && typeof existing === "object" && !Array.isArray(existing) ? { ...existing } : {};
  if (!base.version) base.version = rendered.version ?? 1;
  const existingHooks = base.hooks && typeof base.hooks === "object" && !Array.isArray(base.hooks) ? { ...base.hooks } : {};
  // Strip any stale jstack entries even from events no longer emitted.
  for (const [ev, list] of Object.entries(existingHooks)) {
    if (!Array.isArray(list)) continue;
    const kept = list.filter((item) => !isJstackHookCommand(item?.command));
    if (kept.length > 0) existingHooks[ev] = kept;
    else delete existingHooks[ev];
  }
  for (const [ev, list] of Object.entries(rendered.hooks)) {
    const kept = Array.isArray(existingHooks[ev]) ? existingHooks[ev] : [];
    existingHooks[ev] = [...kept, ...list];
  }
  base.hooks = existingHooks;
  return base;
}

export function mergeClaudeSettingsHooks(existing, renderedHooks) {
  const base = existing && typeof existing === "object" && !Array.isArray(existing) ? { ...existing } : {};
  const existingHooks = base.hooks && typeof base.hooks === "object" && !Array.isArray(base.hooks) ? { ...base.hooks } : {};
  for (const [ev, list] of Object.entries(existingHooks)) {
    if (!Array.isArray(list)) continue;
    const kept = list.filter((g) => !isJstackClaudeHookGroup(g));
    if (kept.length > 0) existingHooks[ev] = kept;
    else delete existingHooks[ev];
  }
  for (const [ev, list] of Object.entries(renderedHooks)) {
    const kept = Array.isArray(existingHooks[ev]) ? existingHooks[ev] : [];
    existingHooks[ev] = [...kept, ...list];
  }
  base.hooks = existingHooks;
  return base;
}

export function renderMcp(host, localCfg, repoRoot) {
  const localAideScript = join(repoRoot, "local-aide", "scripts", "local-aide-mcp.mjs");
  const baseEnv = {
    LOCAL_AIDE_PLATFORM: host.id,
    LOCAL_AIDE_STATE_DIR: localCfg.localAide.stateDir,
  };

  if (host.id === "antigravity") {
    return {
      mcpServers: {
        "local-aide": {
          command: localCfg.node,
          args: [localAideScript],
          env: baseEnv,
          tools: {
            local_analyze: { eager: true },
            local_execute: { eager: true },
            local_agent: { eager: true },
          },
        },
      },
    };
  }

  if (host.id === "cursor") {
    const ptMcpScript = join(repoRoot, "prompt-translator", "src", "cli", "mcp-cursor.mjs");
    const graphifyFastpath = join(repoRoot, "graphify", "graphify", "auto", "hook_fastpath.py");
    const deltaCmd = [localCfg.python, "-S", graphifyFastpath, "delta", "--workspace", "{workspaceRoot}", "--host", "cursor"];
    return {
      "local-aide": {
        command: localCfg.node,
        args: [localAideScript],
        env: baseEnv,
      },
      "prompt-translator": {
        command: localCfg.node,
        args: [ptMcpScript],
        env: {
          PROMPT_TRANSLATOR_GRAPHIFY_DELTA_CMD: JSON.stringify(deltaCmd),
          PROMPT_TRANSLATOR_LOCAL_AIDE_ROOT: join(repoRoot, "local-aide"),
        },
      },
    };
  }

  if (host.id === "claude") {
    return {
      "local-aide": {
        command: localCfg.node,
        args: [localAideScript],
        env: baseEnv,
      },
    };
  }

  if (host.id === "codex") {
    return [
      "[mcp_servers.local-aide]",
      `command = ${tomlString(localCfg.node)}`,
      `args = [${tomlString(localAideScript)}]`,
      "",
      "[mcp_servers.local-aide.env]",
      `LOCAL_AIDE_PLATFORM = ${tomlString("codex")}`,
      `LOCAL_AIDE_STATE_DIR = ${tomlString(localCfg.localAide.stateDir)}`,
    ].join("\n");
  }

  throw new Error(`Unsupported MCP host: ${host.id}`);
}

export function renderAntigravityPluginJson() {
  return (
    JSON.stringify(
      {
        name: "jstack",
        displayName: "J-Stack",
        version: "1.0.0",
        description: "Unified J-Stack skills, rules, agents, hooks, and local-aide MCP server.",
      },
      null,
      2
    ) + "\n"
  );
}

export function renderAntigravitySwarmConfig(repoRoot) {
  return readFileSync(join(repoRoot, "local-aide", "swarm-config.json"), "utf8").replace(/\r\n/g, "\n");
}

// Parse the executable + script path from a rendered command string (respects double quotes).
export function splitCommandArgs(cmd) {
  const args = [];
  let cur = "";
  let inQuote = false;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (ch === '"' && cmd[i - 1] !== "\\") {
      inQuote = !inQuote;
    } else if (!inQuote && /\s/.test(ch)) {
      if (cur.length) {
        args.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length) args.push(cur);
  return args;
}

export function extractHookCommands(hostId, parsed) {
  const cmds = [];
  if (hostId === "antigravity") {
    for (const group of Object.values(parsed || {})) {
      if (!group || typeof group !== "object") continue;
      for (const [k, v] of Object.entries(group)) {
        if (k === "enabled" || !Array.isArray(v)) continue;
        for (const item of v) {
          if (item?.command) cmds.push(item.command);
          if (Array.isArray(item?.hooks)) {
            for (const h of item.hooks) if (h?.command) cmds.push(h.command);
          }
        }
      }
    }
  } else if (hostId === "cursor") {
    for (const list of Object.values(parsed?.hooks || {})) {
      if (!Array.isArray(list)) continue;
      for (const item of list) if (item?.command) cmds.push(item.command);
    }
  } else if (hostId === "claude" || hostId === "codex") {
    for (const list of Object.values(parsed?.hooks || {})) {
      if (!Array.isArray(list)) continue;
      for (const group of list) {
        if (!Array.isArray(group?.hooks)) continue;
        for (const h of group.hooks) if (h?.command) cmds.push(h.command);
      }
    }
  }
  return cmds;
}
