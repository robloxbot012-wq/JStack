import { execFile } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { redactSecrets } from "../core/redactor.mjs";

const execFileAsync = promisify(execFile);

const IGNORED_TOP_DIRS = new Set([
  ".git", "node_modules", ".venv", "venv", "__pycache__", "dist", "build",
  ".next", "target", ".idea", ".vscode", "out", "bin", "obj",
]);

const BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".svg", ".pdf",
  ".exe", ".dll", ".pdb", ".pt", ".pth", ".safetensors", ".gguf", ".onnx",
  ".bin", ".zip", ".gz", ".tar", ".7z", ".sqlite", ".db", ".woff", ".woff2", ".ttf",
]);

const SENSITIVE_NAME_PATTERNS = [
  /^\.env(?:\..+)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)/i,
  /^\.(?:npmrc|pypirc|netrc)$/i,
  /secret/i,
  /credential/i,
  /token/i,
  /^auth\.json$/i,
  /^service-account.*\.json$/i,
];

function isSensitivePath(relOrAbs) {
  const norm = relOrAbs.replace(/\\/g, "/");
  if (/(^|\/)\.git(\/|$)/i.test(norm)) return true;
  if (/local-aide\/config\.json$/i.test(norm)) return true;
  const parts = norm.split("/");
  for (const seg of parts) {
    if (!seg) continue;
    for (const pat of SENSITIVE_NAME_PATTERNS) {
      if (pat.test(seg)) return true;
    }
  }
  return false;
}

function isInsideRoot(realTarget, realRoot) {
  const a = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const b = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
  const rel = relative(a, b);
  return rel !== "" ? !rel.startsWith("..") && !isAbsolute(rel) : true;
}

function readBoundedPrefix(filePath, maxBytes = 4096) {
  let fd = -1;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return null;
    if (st.size > 2 * 1024 * 1024) return null;
    const ext = extname(filePath).toLowerCase();
    if (BINARY_EXTS.has(ext)) return null;

    fd = openSync(filePath, "r");
    const len = Math.min(maxBytes, st.size);
    const buf = Buffer.allocUnsafe(len);
    const read = readSync(fd, buf, 0, len, 0);
    const slice = buf.subarray(0, read);
    const sniffLen = Math.min(512, slice.length);
    for (let i = 0; i < sniffLen; i += 1) {
      if (slice[i] === 0) return null;
    }
    return slice.toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch {}
    }
  }
}

function sliceAroundLineHint(text, lineHint, maxChars) {
  if (!lineHint) {
    return text.length > maxChars ? `${text.slice(0, maxChars)}...` : text;
  }
  const lines = text.split(/\r?\n/);
  const start = Math.max(0, lineHint.start - 15);
  const end = Math.min(lines.length, (lineHint.end || lineHint.start) + 25);
  const snippet = lines.slice(start, end).join("\n");
  return snippet.length > maxChars ? `${snippet.slice(0, maxChars)}...` : snippet;
}

function parseMentionCandidate(rawToken) {
  let clean = String(rawToken || "").trim();
  const isAtMention = clean.startsWith("@");
  if (isAtMention) clean = clean.slice(1);
  if ((clean.startsWith('"') && clean.endsWith('"')) || (clean.startsWith("'") && clean.endsWith("'"))) {
    clean = clean.slice(1, -1);
  }
  let lineHint = null;
  const lineMatch = clean.match(/:(\d+)(?:-(\d+))?$/);
  if (lineMatch) {
    clean = clean.slice(0, lineMatch.index);
    lineHint = {
      start: Math.max(1, Number(lineMatch[1]) - 1),
      end: lineMatch[2] ? Math.max(1, Number(lineMatch[2]) - 1) : null,
    };
  }
  return { rawToken, clean, isAtMention, lineHint };
}

function resolveSafeMention(candidate, realRoot, baseCwd) {
  const { clean, isAtMention, lineHint } = parseMentionCandidate(candidate);
  if (!clean || clean.includes("\0") || clean.startsWith("\\\\.\\") || /^\\\\/.test(clean) || /:\/\//.test(clean)) {
    return null;
  }

  let resolved = isAbsolute(clean) ? resolve(clean) : resolve(baseCwd, clean);
  if (!existsSync(resolved) && !isAbsolute(clean) && !clean.includes("/") && !clean.includes("\\")) {
    for (const sub of ["src", "app", "scripts", "lib", "packages"]) {
      const probe = resolve(realRoot, sub, clean);
      if (existsSync(probe)) {
        resolved = probe;
        break;
      }
    }
  }
  if (!existsSync(resolved)) return null;

  let realTarget;
  try {
    realTarget = realpathSync(resolved);
  } catch {
    return null;
  }

  if (isAtMention || !isAbsolute(clean)) {
    if (!isInsideRoot(realTarget, realRoot)) return null;
  }
  if (isSensitivePath(realTarget)) return null;

  const content = readBoundedPrefix(realTarget, 8192);
  if (content === null) return null;

  const rel = isInsideRoot(realTarget, realRoot)
    ? relative(realRoot, realTarget).replace(/\\/g, "/") || basename(realTarget)
    : realTarget;
  const excerpt = redactSecrets(sliceAroundLineHint(content, lineHint, 400));
  return {
    mention: candidate,
    resolvedPath: rel,
    excerpt,
    truncated: content.length > excerpt.length,
  };
}

async function runGitSignal(root, signal) {
  if (!existsSync(join(root, ".git"))) {
    return { branch: null, statusLines: [] };
  }
  try {
    const [branchRes, statusRes] = await Promise.all([
      execFileAsync("git", ["-C", root, "--no-optional-locks", "rev-parse", "--abbrev-ref", "HEAD"], {
        windowsHide: true,
        signal,
        maxBuffer: 64 * 1024,
      }),
      execFileAsync(
        "git",
        ["-C", root, "--no-optional-locks", "status", "--short", "--untracked-files=normal"],
        { windowsHide: true, signal, maxBuffer: 128 * 1024 }
      ),
    ]);
    const branch = branchRes.stdout.trim() || null;
    const statusLines = statusRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trimEnd().slice(0, 120))
      .filter(Boolean)
      .slice(0, 15);
    return { branch, statusLines };
  } catch {
    // Fallback to reading .git/HEAD if git binary is absent or timed out.
    try {
      const head = readFileSync(join(root, ".git", "HEAD"), "utf8").trim();
      const refMatch = head.match(/^ref:\s+refs\/heads\/(.+)$/);
      return { branch: refMatch ? refMatch[1] : head.slice(0, 12), statusLines: [] };
    } catch {
      return { branch: null, statusLines: [] };
    }
  }
}

function readManifestHint(root) {
  const pkgPath = join(root, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      const deps = Object.keys(pkg.dependencies || {}).slice(0, 8);
      return `package.json (${pkg.name || basename(root)}${deps.length ? `; deps: ${deps.join(", ")}` : ""})`;
    } catch {}
  }
  const pyPath = join(root, "pyproject.toml");
  if (existsSync(pyPath)) {
    const raw = readBoundedPrefix(pyPath, 1024);
    if (raw) {
      const nameMatch = raw.match(/name\s*=\s*"([^"]+)"/);
      return `pyproject.toml (${nameMatch ? nameMatch[1] : basename(root)})`;
    }
  }
  return null;
}

/**
 * Collect strictly read-only, bounded workspace context (<=300ms, <=4500 chars).
 * @param {import("../core/types.mjs").HookRequest} request
 * @param {import("../core/types.mjs").ParsedPrompt} parsed
 * @param {{ budgetMs?: number, maxChars?: number }} [opts]
 * @returns {Promise<import("../core/types.mjs").WorkspaceContext>}
 */
export async function collectWorkspaceContext(request, parsed, opts = {}) {
  const budgetMs = opts.budgetMs || 300;
  const maxChars = opts.maxChars || 2500;
  const startMs = Date.now();
  const rootCandidate = request.workspaceRoot || request.cwd || null;

  if (!rootCandidate || !existsSync(rootCandidate)) {
    return {
      workspaceRoot: null,
      repoName: null,
      gitBranch: null,
      gitStatusShort: [],
      topLevelEntries: [],
      manifestHint: null,
      overviewSource: null,
      overviewExcerpt: null,
      referencedFiles: [],
      observedPaths: [],
      elapsedMs: Date.now() - startMs,
      budgetTruncated: false,
    };
  }

  let realRoot;
  try {
    realRoot = realpathSync(rootCandidate);
  } catch {
    realRoot = resolve(rootCandidate);
  }

  const baseCwd = request.cwd && existsSync(request.cwd) ? realpathSync(request.cwd) : realRoot;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budgetMs);
  let budgetTruncated = false;

  const topLevelEntries = [];
  const observedPaths = [];
  let manifestHint = null;
  let overviewSource = null;
  let overviewExcerpt = null;
  const referencedFiles = [];

  try {
    try {
      const entries = readdirSync(realRoot, { withFileTypes: true });
      entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (IGNORED_TOP_DIRS.has(ent.name)) continue;
        if (topLevelEntries.length >= 25) break;
        const label = ent.isDirectory() ? `${ent.name}/` : ent.name;
        topLevelEntries.push(label);
        observedPaths.push(ent.name);
      }
    } catch {}

    manifestHint = readManifestHint(realRoot);

    const graphReportPath = join(realRoot, "graphify-out", "GRAPH_REPORT.md");
    const readmePath = existsSync(join(realRoot, "README.md"))
      ? join(realRoot, "README.md")
      : join(realRoot, "readme.md");

    if (existsSync(graphReportPath) && !isSensitivePath(graphReportPath)) {
      const txt = readBoundedPrefix(graphReportPath, 4096);
      if (txt) {
        overviewSource = "GRAPH_REPORT.md";
        overviewExcerpt = redactSecrets(txt).slice(0, 500);
      }
    } else if (existsSync(readmePath) && !isSensitivePath(readmePath)) {
      const txt = readBoundedPrefix(readmePath, 4096);
      if (txt) {
        overviewSource = "README.md";
        overviewExcerpt = redactSecrets(txt).slice(0, 500);
      }
    }

    const candidates = [...new Set([...parsed.atFileMentions, ...parsed.filePaths])];
    for (const cand of candidates) {
      if (referencedFiles.length >= 2) break;
      if (Date.now() - startMs >= budgetMs - 20) {
        budgetTruncated = true;
        break;
      }
      const resolved = resolveSafeMention(cand, realRoot, baseCwd);
      if (resolved) {
        referencedFiles.push(resolved);
        if (!observedPaths.includes(resolved.resolvedPath)) {
          observedPaths.push(resolved.resolvedPath);
        }
      }
    }

    const gitRes = await runGitSignal(realRoot, controller.signal);
    for (const line of gitRes.statusLines) {
      const pathPart = line.slice(3).trim().split(" -> ").pop();
      if (pathPart && !observedPaths.includes(pathPart)) {
        observedPaths.push(pathPart);
      }
    }

    // Enforce global character cap across variable fields while preserving identity/observedPaths.
    const measureTotal = () =>
      (manifestHint?.length || 0) +
      topLevelEntries.join(", ").length +
      gitRes.statusLines.join("\n").length +
      (overviewExcerpt?.length || 0) +
      referencedFiles.reduce((acc, f) => acc + f.excerpt.length + f.resolvedPath.length, 0);

    if (measureTotal() > maxChars) {
      budgetTruncated = true;
      overviewExcerpt = overviewExcerpt ? overviewExcerpt.slice(0, 250) : null;
      for (const rf of referencedFiles) {
        if (measureTotal() <= maxChars) break;
        rf.excerpt = rf.excerpt.slice(0, 200);
        rf.truncated = true;
      }
    }

    return {
      workspaceRoot: realRoot,
      repoName: basename(realRoot),
      gitBranch: gitRes.branch,
      gitStatusShort: gitRes.statusLines,
      topLevelEntries,
      manifestHint,
      overviewSource,
      overviewExcerpt,
      referencedFiles,
      observedPaths: observedPaths.slice(0, 80),
      elapsedMs: Date.now() - startMs,
      budgetTruncated,
    };
  } finally {
    clearTimeout(timer);
  }
}
