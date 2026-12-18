// Pure installation planner + atomic apply/backup/manifest/rollback + verification for J-Stack.
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  buildPlaceholderMap,
  extractHookCommands,
  isJstackHookCommand,
  lintRenderedContent,
  mergeClaudeSettingsHooks,
  mergeCursorHooks,
  renderAgents,
  renderAntigravityPluginJson,
  renderAntigravitySwarmConfig,
  renderHooks,
  renderMcp,
  renderRules,
  renderSkills,
  resolveDestPath,
  RULES,
  splitCommandArgs,
} from "./render.mjs";
import { hookEntriesFor } from "./hosts.mjs";

const RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RETRY_DELAYS_MS = [10, 25, 50];
const REG_RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const REG_MONITOR_NAME = "LocalAideMonitor";

const ANTIGRAVITY_RETIRE_PLUGINS = ["migrated-settings", "auto-graphify", "prompt-translator", "pstack"];
const ANTIGRAVITY_RETIRE_SKILLS = ["newproject", "persistent"];
const CURSOR_LEGACY_PLUGINS = ["jstack", "jstack-skills"];

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

export function sha256(content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
  return createHash("sha256").update(buf).digest("hex");
}

export function atomicWriteSync(targetPath, content) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.jstack.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmpPath, content);
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        renameSync(tmpPath, targetPath);
        return;
      } catch (err) {
        if (!RETRY_CODES.has(err?.code) || attempt === RETRY_DELAYS_MS.length) throw err;
        sleepSync(RETRY_DELAYS_MS[attempt]);
      }
    }
  } finally {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {}
  }
}

function lstatOrNull(p) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

function removeLinkOnly(linkPath) {
  try {
    unlinkSync(linkPath);
  } catch (err) {
    if (err?.code === "EPERM" || err?.code === "EISDIR") rmdirSync(linkPath);
    else throw err;
  }
}

function createDirLink(target, linkPath) {
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

function dirHasAnyFiles(dir) {
  const st = lstatOrNull(dir);
  if (!st) return false;
  if (!st.isDirectory() || st.isSymbolicLink()) return true;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isSymbolicLink() || !ent.isDirectory()) return true;
    if (dirHasAnyFiles(p)) return true;
  }
  return false;
}

function removeContentsKeepLockedEmptyDirs(dir, locked = []) {
  const st = lstatOrNull(dir);
  if (!st) return locked;
  if (st.isSymbolicLink()) {
    removeLinkOnly(dir);
    return locked;
  }
  if (!st.isDirectory()) {
    unlinkSync(dir);
    return locked;
  }
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isSymbolicLink()) {
      removeLinkOnly(p);
    } else if (ent.isDirectory()) {
      removeContentsKeepLockedEmptyDirs(p, locked);
    } else {
      unlinkSync(p);
    }
  }
  try {
    rmdirSync(dir);
  } catch (err) {
    if (RETRY_CODES.has(err?.code)) locked.push(dir);
    else throw err;
  }
  return locked;
}

function movePathSafe(from, to, { allowLockedEmptyStub = false } = {}) {
  mkdirSync(dirname(to), { recursive: true });
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      renameSync(from, to);
      return { lockedEmptyDirs: [] };
    } catch (err) {
      if (err?.code === "EXDEV") break;
      if (!RETRY_CODES.has(err?.code)) throw err;
      if (attempt < RETRY_DELAYS_MS.length) {
        sleepSync(RETRY_DELAYS_MS[attempt]);
      }
    }
  }
  cpSync(from, to, { recursive: true, verbatimSymlinks: true });
  try {
    rmSync(from, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    return { lockedEmptyDirs: [] };
  } catch (err) {
    if (allowLockedEmptyStub && RETRY_CODES.has(err?.code)) {
      const lockedEmptyDirs = removeContentsKeepLockedEmptyDirs(from);
      return { lockedEmptyDirs };
    }
    throw err;
  }
}

function pruneEmptyDirsUpTo(startDir, stopDir) {
  const stop = resolve(stopDir);
  let cur = resolve(startDir);
  while (cur !== stop && cur.startsWith(stop)) {
    try {
      const entries = readdirSync(cur);
      if (entries.length > 0) break;
      rmdirSync(cur);
      cur = dirname(cur);
    } catch {
      break;
    }
  }
}

function makeTimestamp() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}-${pad(d.getUTCMilliseconds(), 3)}`;
}

function gitHead(repoRoot) {
  const res = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8", windowsHide: true });
  return res.status === 0 ? res.stdout.trim() : "unknown";
}

export function resolveHomes(localCfg, homeOverride = null) {
  if (homeOverride) {
    const base = resolve(homeOverride);
    return {
      sandbox: true,
      jstackHome: join(base, ".jstack"),
      hostHomes: {
        antigravity: join(base, ".gemini"),
        cursor: join(base, ".cursor"),
        claude: join(base, ".claude"),
        codex: join(base, ".codex"),
      },
    };
  }
  return {
    sandbox: false,
    jstackHome: join(os.homedir(), ".jstack"),
    hostHomes: Object.fromEntries(Object.entries(localCfg.hosts).map(([id, h]) => [id, resolve(h.home)])),
  };
}

export function blockMarkers(marker, commentStyle) {
  if (commentStyle === "hash") {
    return { start: `# >>> ${marker}`, end: `# <<< ${marker}` };
  }
  return { start: `<!-- >>> ${marker} -->`, end: `<!-- <<< ${marker} -->` };
}

export function renderBlock(existingText, { marker, commentStyle, body }) {
  const { start, end } = blockMarkers(marker, commentStyle);
  const block = `${start}\n${body.trimEnd()}\n${end}`;
  if (!existingText || !existingText.length) {
    return `${block}\n`;
  }
  const eol = existingText.includes("\r\n") ? "\r\n" : "\n";
  const norm = existingText.replace(/\r\n/g, "\n");
  const startIdx = norm.indexOf(start);
  const endIdx = startIdx >= 0 ? norm.indexOf(end, startIdx + start.length) : -1;
  let result;
  if (startIdx >= 0 && endIdx >= 0) {
    const before = norm.slice(0, startIdx);
    const after = norm.slice(endIdx + end.length);
    result = `${before}${block}${after}`;
    if (!result.endsWith("\n")) result += "\n";
  } else {
    const sep = norm.endsWith("\n\n") ? "" : norm.endsWith("\n") ? "\n" : "\n\n";
    result = `${norm}${sep}${block}\n`;
  }
  return eol === "\r\n" ? result.replace(/\n/g, "\r\n") : result;
}

function readExistingJsonStrict(filePath) {
  if (!existsSync(filePath)) return { existed: false, raw: null, obj: {} };
  const raw = readFileSync(filePath, "utf8");
  const trimmed = raw.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return { existed: true, raw, obj: {} };
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`Refusing to overwrite invalid JSON at ${filePath}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Refusing to overwrite non-object JSON at ${filePath}`);
  }
  return { existed: true, raw, obj: parsed };
}

function mergeMcpServers(existingObj, serversMap) {
  const next = { ...existingObj };
  const prevServers =
    next.mcpServers && typeof next.mcpServers === "object" && !Array.isArray(next.mcpServers)
      ? { ...next.mcpServers }
      : {};
  for (const [name, def] of Object.entries(serversMap)) {
    prevServers[name] = def;
  }
  next.mcpServers = prevServers;
  return next;
}

function queryRegRunMonitor() {
  if (process.platform !== "win32") return null;
  const res = spawnSync("reg", ["query", REG_RUN_KEY, "/v", REG_MONITOR_NAME], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.status !== 0) return null;
  const line = res.stdout
    .split(/\r?\n/)
    .find((l) => l.includes(REG_MONITOR_NAME) && l.includes("REG_"));
  if (!line) return null;
  const m = line.match(/REG_\S+\s+(.*)$/);
  return m ? m[1].trim() : null;
}

function setRegRunMonitor(value) {
  if (process.platform !== "win32") return;
  if (value === null || value === undefined) {
    spawnSync("reg", ["delete", REG_RUN_KEY, "/v", REG_MONITOR_NAME, "/f"], {
      encoding: "utf8",
      windowsHide: true,
    });
    return;
  }
  const res = spawnSync("reg", ["add", REG_RUN_KEY, "/v", REG_MONITOR_NAME, "/t", "REG_SZ", "/d", value, "/f"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.status !== 0) throw new Error(`reg add failed: ${res.stderr || res.stdout}`);
}

function queryPipEditableLocation(pythonExe, pkg = "graphifyy") {
  const res = spawnSync(pythonExe, ["-m", "pip", "show", pkg], { encoding: "utf8", windowsHide: true });
  if (res.status !== 0) return null;
  const line = res.stdout.split(/\r?\n/).find((l) => l.startsWith("Editable project location:"));
  return line ? line.slice("Editable project location:".length).trim() : null;
}

function installPipEditable(pythonExe, targetPath) {
  const res = spawnSync(pythonExe, ["-m", "pip", "install", "-e", targetPath, "--no-deps"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.status !== 0) throw new Error(`pip install -e ${targetPath} failed: ${res.stderr || res.stdout}`);
}

function readPreviousManifest(jstackHome, hostId) {
  const p = join(jstackHome, "state", `install-${hostId}.json`);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

export function planHost(hostId, hostsDoc, localCfg, opts = {}) {
  const repoRoot = opts.repoRoot;
  const host = hostsDoc.hosts.find((h) => h.id === hostId);
  if (!host) throw new Error(`Unknown host: ${hostId}`);

  const { sandbox, jstackHome, hostHomes } = resolveHomes(localCfg, opts.homeOverride ?? null);
  const home = hostHomes[hostId];
  const placeholderMap = buildPlaceholderMap(host, localCfg, repoRoot);

  const skills = renderSkills(host, placeholderMap, repoRoot);
  const rules = renderRules(host, placeholderMap, repoRoot);
  const agents = renderAgents(host, placeholderMap, repoRoot);

  const violations = [...skills.violations, ...rules.violations, ...agents.violations];
  if (violations.length) {
    throw new Error(`Render lint failed for ${hostId}:\n  ${violations.join("\n  ")}`);
  }

  const ops = [];
  const managedFiles = {};
  const warnings = [];
  const replacedJunctions = new Set();

  function addWrite(filePath, content, { forceWrite = false } = {}) {
    const abs = resolve(filePath);
    const nextSha = sha256(content);
    managedFiles[abs] = nextSha;
    if (!forceWrite) {
      const st = lstatOrNull(abs);
      if (st && st.isFile() && sha256(readFileSync(abs)) === nextSha) return;
    }
    ops.push({ kind: "write", path: abs, content, sha: nextSha });
  }

  function addMergeJson(filePath, pointer, transformFn) {
    const abs = resolve(filePath);
    const { existed, raw, obj } = readExistingJsonStrict(abs);
    const merged = transformFn(obj);
    const nextContent = `${JSON.stringify(merged, null, 2)}\n`;
    const nextSha = sha256(nextContent);
    if (existed && sha256(raw) === nextSha) return;
    ops.push({ kind: "merge-json", path: abs, pointer, content: nextContent, sha: nextSha });
  }

  function addBlock(filePath, marker, commentStyle, body) {
    const abs = resolve(filePath);
    const existing = existsSync(abs) ? readFileSync(abs, "utf8") : "";
    const nextContent = renderBlock(existing, { marker, commentStyle, body });
    const nextSha = sha256(nextContent);
    if (existsSync(abs) && sha256(existing) === nextSha) return;
    ops.push({ kind: "block", path: abs, marker, commentStyle, content: nextContent, sha: nextSha });
  }

  // 1. Skills (copies, never junctions; safely replace any pre-existing skill junction)
  const skillsDest = resolveDestPath(host.dest.skills, home);
  for (const name of skills.skillNames) {
    const skillDir = join(skillsDest, name);
    const st = lstatOrNull(skillDir);
    if (st && st.isSymbolicLink()) {
      ops.push({ kind: "unlink-junction", path: skillDir });
      replacedJunctions.add(name);
    }
  }
  for (const f of skills.files) {
    addWrite(join(skillsDest, f.relPath), f.content, { forceWrite: replacedJunctions.has(f.skill) });
  }

  // 2. Rules
  const rulesDest = resolveDestPath(host.dest.rules.path, home);
  if (rules.kind === "block") {
    addBlock(rulesDest, "jstack", "html", rules.blockBody);
  } else {
    for (const f of rules.files) {
      addWrite(join(rulesDest, f.filename), f.content);
    }
  }

  // 3. Agents
  const agentsDest = resolveDestPath(host.dest.agents, home);
  for (const f of agents.files) {
    addWrite(join(agentsDest, f.filename), f.content);
  }

  // 4. MCP config
  const mcpDest = resolveDestPath(host.dest.mcp.path, home);
  const mcpPayload = renderMcp(host, localCfg, repoRoot);
  if (hostId === "antigravity") {
    addWrite(mcpDest, `${JSON.stringify(mcpPayload, null, 2)}\n`);
  } else if (host.dest.mcp.kind === "json") {
    addMergeJson(mcpDest, host.dest.mcp.pointer, (obj) => mergeMcpServers(obj, mcpPayload));
  } else if (host.dest.mcp.kind === "toml-block") {
    addBlock(mcpDest, "jstack", "hash", mcpPayload);
  }

  // 5. Hooks config
  const hooksDest = resolveDestPath(host.dest.hooks.path, home);
  const hooksPayload = renderHooks(hostsDoc, host, localCfg, repoRoot);
  if (host.dest.hooks.kind === "antigravity-plugin" || host.dest.hooks.kind === "codex") {
    addWrite(hooksDest, `${JSON.stringify(hooksPayload, null, 2)}\n`);
  } else if (host.dest.hooks.kind === "cursor") {
    addMergeJson(hooksDest, "/hooks", (obj) => mergeCursorHooks(obj, hooksPayload));
  } else if (host.dest.hooks.kind === "claude-settings") {
    addMergeJson(hooksDest, "/hooks", (obj) => mergeClaudeSettingsHooks(obj, hooksPayload));
  }

  // 6. Host-specific files and cleanups
  if (hostId === "antigravity") {
    const pluginRoot = resolve(join(home, "config", "plugins", "jstack"));
    addWrite(join(pluginRoot, "plugin.json"), renderAntigravityPluginJson());
    addWrite(join(pluginRoot, "swarm-config.json"), renderAntigravitySwarmConfig(repoRoot));

    for (const name of ANTIGRAVITY_RETIRE_PLUGINS) {
      const from = resolve(join(home, "config", "plugins", name));
      if (lstatOrNull(from)) {
        if (dirHasAnyFiles(from)) {
          ops.push({ kind: "move", from, toRelBackup: join("retired", "plugins", name) });
        } else {
          ops.push({ kind: "remove-empty-stub", path: from });
        }
      }
    }
    for (const name of ANTIGRAVITY_RETIRE_SKILLS) {
      const from = resolve(join(home, "config", "skills", name));
      if (lstatOrNull(from)) {
        if (dirHasAnyFiles(from)) {
          ops.push({ kind: "move", from, toRelBackup: join("retired", "skills", name) });
        } else {
          ops.push({ kind: "remove-empty-stub", path: from });
        }
      }
    }
  }

  if (hostId === "cursor") {
    for (const name of CURSOR_LEGACY_PLUGINS) {
      const p = resolve(join(home, "plugins", "local", name));
      if (lstatOrNull(p)) {
        ops.push({ kind: "remove", path: p, reason: "legacy-plugin" });
      }
    }
  }

  // 7. Stale-file pruning from previous manifest (only if current sha matches manifest sha)
  const prevManifest = readPreviousManifest(jstackHome, hostId);
  if (prevManifest && prevManifest.managedFiles && typeof prevManifest.managedFiles === "object") {
    for (const [prevPath, prevSha] of Object.entries(prevManifest.managedFiles)) {
      const abs = resolve(prevPath);
      if (abs in managedFiles) continue;
      const st = lstatOrNull(abs);
      if (!st || !st.isFile()) continue;
      const curSha = sha256(readFileSync(abs));
      if (curSha === prevSha) {
        ops.push({ kind: "remove", path: abs, reason: "stale" });
      } else {
        warnings.push(`Skipped stale file modified by user: ${abs}`);
      }
    }
  }

  // 8. Live-only Antigravity registry + pip cutover (strictly skipped in --home sandbox)
  const registry = [];
  let pip = null;
  if (hostId === "antigravity" && !sandbox) {
    const desiredMonitor = `"${join(repoRoot, "local-aide", "monitor", "dist", "LocalAideMonitor.exe")}" --minimized`;
    const curMonitor = queryRegRunMonitor();
    if (curMonitor === null || curMonitor.toLowerCase() !== desiredMonitor.toLowerCase()) {
      registry.push({
        key: REG_RUN_KEY,
        name: REG_MONITOR_NAME,
        prevValue: curMonitor,
        nextValue: desiredMonitor,
      });
    }
    const desiredGraphify = resolve(join(repoRoot, "graphify"));
    const curGraphify = queryPipEditableLocation(localCfg.python, "graphifyy");
    if (!curGraphify || resolve(curGraphify).toLowerCase() !== desiredGraphify.toLowerCase()) {
      pip = { pkg: "graphifyy", prevPath: curGraphify, nextPath: desiredGraphify };
    }
  }

  return {
    host: hostId,
    home,
    jstackHome,
    sandbox,
    repoRoot,
    python: localCfg.python,
    skillCount: skills.skillNames.length,
    ops,
    managedFiles,
    registry,
    pip,
    warnings,
  };
}

export function applyPlan(planResult) {
  const { host, home, jstackHome, sandbox, repoRoot, python, ops, managedFiles, registry, pip, warnings } = planResult;
  if (ops.length === 0 && registry.length === 0 && !pip) {
    return { host, applied: 0, skipped: true, backupDir: null, manifestPath: null, warnings };
  }

  const ts = makeTimestamp();
  const backupDir = join(jstackHome, "backups", ts, host);
  mkdirSync(backupDir, { recursive: true });

  const recordedOps = [];
  let backupSeq = 0;

  function backupFile(absPath) {
    const st = lstatOrNull(absPath);
    if (!st) return { prevExisted: false, prevSha: null, backupRel: null };
    if (st.isSymbolicLink()) {
      return { prevExisted: true, prevIsLink: true, prevTarget: readlinkSync(absPath), prevSha: null, backupRel: null };
    }
    const raw = readFileSync(absPath);
    backupSeq += 1;
    const backupRel = join("files", `${String(backupSeq).padStart(4, "0")}.bak`);
    const dst = join(backupDir, backupRel);
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, raw);
    return { prevExisted: true, prevSha: sha256(raw), backupRel };
  }

  for (const op of ops) {
    if (op.kind === "unlink-junction") {
      const st = lstatOrNull(op.path);
      if (st && st.isSymbolicLink()) {
        const prevTarget = readlinkSync(op.path);
        removeLinkOnly(op.path);
        recordedOps.push({ kind: "unlink-junction", path: op.path, prevTarget });
      }
      continue;
    }

    if (op.kind === "write" || op.kind === "merge-json" || op.kind === "block") {
      const bak = backupFile(op.path);
      if (bak.prevIsLink) removeLinkOnly(op.path);
      atomicWriteSync(op.path, op.content);
      recordedOps.push({
        kind: op.kind,
        path: op.path,
        ...(op.pointer ? { pointer: op.pointer } : {}),
        ...(op.marker ? { marker: op.marker } : {}),
        sha: op.sha,
        ...bak,
      });
      continue;
    }

    if (op.kind === "move") {
      const dst = join(backupDir, op.toRelBackup);
      const res = movePathSafe(op.from, dst, { allowLockedEmptyStub: true });
      if (res.lockedEmptyDirs.length > 0) {
        warnings.push(
          `Emptied locked legacy dir ${op.from} (backed up to ${dst}); close host and re-run install to remove empty stub(s).`
        );
      }
      recordedOps.push({ kind: "move", from: op.from, toRelBackup: op.toRelBackup });
      continue;
    }

    if (op.kind === "remove-empty-stub") {
      if (lstatOrNull(op.path) && !dirHasAnyFiles(op.path)) {
        const locked = removeContentsKeepLockedEmptyDirs(op.path);
        if (locked.length > 0) {
          warnings.push(`Empty legacy dir stub still locked by running host: ${op.path}`);
        }
      }
      continue;
    }

    if (op.kind === "remove") {
      const st = lstatOrNull(op.path);
      if (!st) continue;
      if (st.isSymbolicLink()) {
        const prevTarget = readlinkSync(op.path);
        removeLinkOnly(op.path);
        recordedOps.push({ kind: "remove", path: op.path, reason: op.reason, prevIsLink: true, prevTarget });
      } else if (st.isDirectory()) {
        backupSeq += 1;
        const backupRel = join("dirs", `${String(backupSeq).padStart(4, "0")}`);
        movePathSafe(op.path, join(backupDir, backupRel));
        recordedOps.push({ kind: "remove", path: op.path, reason: op.reason, prevIsDir: true, backupRel });
      } else {
        const bak = backupFile(op.path);
        unlinkSync(op.path);
        pruneEmptyDirsUpTo(dirname(op.path), dirname(home));
        recordedOps.push({ kind: "remove", path: op.path, reason: op.reason, ...bak });
      }
    }
  }

  if (!sandbox) {
    for (const r of registry) setRegRunMonitor(r.nextValue);
    if (pip) installPipEditable(python, pip.nextPath);
  }

  const manifest = {
    host,
    home,
    sandbox,
    commit: gitHead(repoRoot),
    at: new Date().toISOString(),
    ts,
    backupDir,
    ops: recordedOps,
    managedFiles,
    registry,
    pip,
  };

  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const statePath = join(jstackHome, "state", `install-${host}.json`);
  atomicWriteSync(statePath, manifestJson);
  atomicWriteSync(join(backupDir, "manifest.json"), manifestJson);

  return { host, applied: recordedOps.length, skipped: false, ts, backupDir, manifestPath: statePath, warnings };
}

export function rollbackHost(hostId, localCfg, opts = {}) {
  const { sandbox, jstackHome } = resolveHomes(localCfg, opts.homeOverride ?? null);
  const statePath = join(jstackHome, "state", `install-${hostId}.json`);
  const manifestPath = opts.to
    ? join(jstackHome, "backups", opts.to, hostId, "manifest.json")
    : statePath;

  if (!existsSync(manifestPath)) {
    throw new Error(`No install manifest found for ${hostId} at ${manifestPath}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const backupDir = manifest.backupDir;
  const stopDir = dirname(manifest.home);

  for (let i = manifest.ops.length - 1; i >= 0; i -= 1) {
    const op = manifest.ops[i];
    if (op.kind === "write" || op.kind === "merge-json" || op.kind === "block") {
      if (op.prevExisted && op.prevIsLink && op.prevTarget) {
        if (lstatOrNull(op.path)) rmSync(op.path, { recursive: true, force: true });
        createDirLink(op.prevTarget, op.path);
      } else if (op.prevExisted && op.backupRel) {
        const raw = readFileSync(join(backupDir, op.backupRel));
        atomicWriteSync(op.path, raw);
      } else {
        if (lstatOrNull(op.path)) {
          unlinkSync(op.path);
          pruneEmptyDirsUpTo(dirname(op.path), stopDir);
        }
      }
      continue;
    }

    if (op.kind === "unlink-junction") {
      const st = lstatOrNull(op.path);
      if (st) {
        if (st.isSymbolicLink()) removeLinkOnly(op.path);
        else rmSync(op.path, { recursive: true, force: true });
      }
      createDirLink(op.prevTarget, op.path);
      continue;
    }

    if (op.kind === "move") {
      const src = join(backupDir, op.toRelBackup);
      if (lstatOrNull(src)) {
        let removedExisting = true;
        if (lstatOrNull(op.from)) {
          try {
            rmSync(op.from, { recursive: true, force: true });
          } catch (err) {
            if (!RETRY_CODES.has(err?.code)) throw err;
            removedExisting = false;
          }
        }
        if (removedExisting) {
          movePathSafe(src, op.from);
        } else {
          cpSync(src, op.from, { recursive: true, force: true, verbatimSymlinks: true });
        }
      }
      continue;
    }

    if (op.kind === "remove") {
      if (op.prevIsLink && op.prevTarget) {
        if (!lstatOrNull(op.path)) createDirLink(op.prevTarget, op.path);
      } else if (op.prevIsDir && op.backupRel) {
        const src = join(backupDir, op.backupRel);
        if (lstatOrNull(src)) movePathSafe(src, op.path);
      } else if (op.backupRel) {
        const raw = readFileSync(join(backupDir, op.backupRel));
        atomicWriteSync(op.path, raw);
      }
    }
  }

  if (!sandbox && !manifest.sandbox) {
    for (const r of manifest.registry ?? []) {
      setRegRunMonitor(r.prevValue ?? null);
    }
    if (manifest.pip?.prevPath) {
      installPipEditable(localCfg.python, manifest.pip.prevPath);
    }
  }

  if (!opts.to && existsSync(statePath)) {
    unlinkSync(statePath);
  }

  return { host: hostId, rolledBackOps: manifest.ops.length, ts: manifest.ts, backupDir };
}

function walkFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

function validateTomlWithPython(pythonExe, filePath) {
  const res = spawnSync(
    pythonExe,
    ["-c", "import sys, tomllib; tomllib.load(open(sys.argv[1], 'rb'))", filePath],
    { encoding: "utf8", windowsHide: true }
  );
  if (res.status !== 0) {
    return `TOML parse error in ${filePath}: ${(res.stderr || res.stdout).trim()}`;
  }
  return null;
}

export function verifyHost(hostId, hostsDoc, localCfg, opts = {}) {
  const host = hostsDoc.hosts.find((h) => h.id === hostId);
  if (!host) throw new Error(`Unknown host: ${hostId}`);

  const { hostHomes } = resolveHomes(localCfg, opts.homeOverride ?? null);
  const home = hostHomes[hostId];
  const errors = [];
  const checks = [];

  // 1. Skills: 68 real directories (not junctions), each with SKILL.md, lint-clean
  const skillsDest = resolveDestPath(host.dest.skills, home);
  if (!existsSync(skillsDest)) {
    errors.push(`Missing skills directory: ${skillsDest}`);
  } else {
    const skillDirs = readdirSync(skillsDest, { withFileTypes: true }).filter((d) =>
      existsSync(join(skillsDest, d.name, "SKILL.md"))
    );
    checks.push({ name: "skills_count", count: skillDirs.length });
    if (skillDirs.length < 68) {
      errors.push(`${hostId}: expected >= 68 skills in ${skillsDest}, found ${skillDirs.length}`);
    }
    for (const d of skillDirs) {
      const p = join(skillsDest, d.name);
      if (lstatSync(p).isSymbolicLink()) {
        errors.push(`${hostId}: skill ${d.name} is still a symlink/junction at ${p}`);
      }
      for (const f of walkFiles(p)) {
        if (/\.(md|mdc|txt)$/i.test(f)) {
          errors.push(...lintRenderedContent(hostId, f, readFileSync(f, "utf8")));
        }
      }
    }
  }

  // 2. Rules
  const rulesDest = resolveDestPath(host.dest.rules.path, home);
  const expectedRules = RULES.filter((r) => r.hosts.includes(hostId));
  if (host.dest.rules.kind === "block") {
    if (!existsSync(rulesDest)) {
      errors.push(`${hostId}: missing rules file ${rulesDest}`);
    } else {
      const txt = readFileSync(rulesDest, "utf8");
      if (!txt.includes("<!-- >>> jstack -->") || !txt.includes("<!-- <<< jstack -->")) {
        errors.push(`${hostId}: missing jstack block markers in ${rulesDest}`);
      }
      const start = txt.indexOf("<!-- >>> jstack -->");
      const end = txt.indexOf("<!-- <<< jstack -->");
      if (start >= 0 && end > start) {
        errors.push(...lintRenderedContent(hostId, rulesDest, txt.slice(start, end)));
      }
    }
  } else {
    for (const r of expectedRules) {
      const fname = host.dest.rules.kind === "dir-mdc" ? `${r.id}.mdc` : r.file;
      const p = join(rulesDest, fname);
      if (!existsSync(p)) errors.push(`${hostId}: missing rule ${p}`);
      else errors.push(...lintRenderedContent(hostId, p, readFileSync(p, "utf8")));
    }
  }

  // 3. Agents
  const agentsDest = resolveDestPath(host.dest.agents, home);
  if (!existsSync(agentsDest)) {
    errors.push(`${hostId}: missing agents dir ${agentsDest}`);
  } else {
    const ext = host.dest.agentFormat === "toml" ? ".toml" : ".md";
    const agentFiles = readdirSync(agentsDest).filter((f) => f.endsWith(ext));
    checks.push({ name: "agents_count", count: agentFiles.length });
    if (agentFiles.length < 3) {
      errors.push(`${hostId}: expected >= 3 ${ext} agents in ${agentsDest}, found ${agentFiles.length}`);
    }
    for (const f of agentFiles) {
      const p = join(agentsDest, f);
      errors.push(...lintRenderedContent(hostId, p, readFileSync(p, "utf8")));
      if (ext === ".toml") {
        const err = validateTomlWithPython(localCfg.python, p);
        if (err) errors.push(err);
      }
    }
  }

  // 4. MCP config
  const mcpDest = resolveDestPath(host.dest.mcp.path, home);
  if (!existsSync(mcpDest)) {
    errors.push(`${hostId}: missing MCP config ${mcpDest}`);
  } else if (host.dest.mcp.kind === "toml-block") {
    const err = validateTomlWithPython(localCfg.python, mcpDest);
    if (err) errors.push(err);
  } else {
    try {
      const parsed = JSON.parse(readFileSync(mcpDest, "utf8"));
      if (!parsed?.mcpServers?.["local-aide"]) {
        errors.push(`${hostId}: mcpServers.local-aide missing in ${mcpDest}`);
      }
      if (hostId === "cursor" && !parsed?.mcpServers?.["prompt-translator"]) {
        errors.push(`${hostId}: mcpServers.prompt-translator missing in ${mcpDest}`);
      }
    } catch (err) {
      errors.push(`${hostId}: invalid JSON in ${mcpDest}: ${err.message}`);
    }
  }

  // 5. Hooks config + script path existence (for all J-Stack hook bindings)
  const hooksDest = resolveDestPath(host.dest.hooks.path, home);
  if (!existsSync(hooksDest)) {
    errors.push(`${hostId}: missing hooks config ${hooksDest}`);
  } else {
    try {
      const parsed = JSON.parse(readFileSync(hooksDest, "utf8"));
      const allCmds = extractHookCommands(hostId, parsed);
      const jstackCmds = allCmds.filter(isJstackHookCommand);
      const expectedCount = hookEntriesFor(hostsDoc, hostId).length;
      checks.push({ name: "hook_commands", count: jstackCmds.length });
      if (jstackCmds.length !== expectedCount) {
        errors.push(`${hostId}: expected ${expectedCount} jstack hook commands in ${hooksDest}, found ${jstackCmds.length}`);
      }
      for (const cmd of jstackCmds) {
        const argv = splitCommandArgs(cmd);
        const scriptArg = argv.find((a) => /\.(mjs|js|py|ps1|cmd|sh)$/i.test(a));
        if (!scriptArg) {
          errors.push(`${hostId}: could not locate script path in hook command: ${cmd}`);
        } else if (!existsSync(scriptArg)) {
          errors.push(`${hostId}: hook script does not exist: ${scriptArg}`);
        }
      }
    } catch (err) {
      errors.push(`${hostId}: invalid JSON in ${hooksDest}: ${err.message}`);
    }
  }

  // 6. Antigravity plugin metadata
  if (hostId === "antigravity") {
    const pluginRoot = resolve(join(home, "config", "plugins", "jstack"));
    for (const f of ["plugin.json", "swarm-config.json"]) {
      const p = join(pluginRoot, f);
      if (!existsSync(p)) errors.push(`antigravity: missing ${p}`);
      else {
        try {
          JSON.parse(readFileSync(p, "utf8"));
        } catch (err) {
          errors.push(`antigravity: invalid JSON in ${p}: ${err.message}`);
        }
      }
    }
  }

  return { ok: errors.length === 0, host: hostId, checks, errors };
}
