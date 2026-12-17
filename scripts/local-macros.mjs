/**
 * local-macros.mjs — 4 high-leverage compound local macro workflows.
 *
 * Exports:
 *   runLocalInvestigate   – graphify-aware code investigation
 *   runLocalApplyPatch    – batched Morph-style multi-file fast apply
 *   runLocalTestFixLoop   – closed-loop test-and-fix runner
 *   runLocalCodeReview    – git diff review with optional auto-fix
 */

import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, relative, basename, extname, isAbsolute } from "node:path";
import { runLocalAide } from "./local-aide-client.mjs";
import { applyTextPatches } from "./patch-utils.mjs";

// ── Shared helpers ──────────────────────────────────────────────────────────

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", ".next", ".venv", "venv",
  "__pycache__", "target", "bin", "obj", ".idea", ".vscode", ".cursor",
  "coverage", ".cache", ".turbo",
]);

const SOURCE_EXTS = new Set([
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
  ".py", ".rs", ".go", ".java", ".c", ".cpp", ".h", ".hpp",
  ".cs", ".rb", ".php", ".swift", ".kt", ".scala",
  ".sh", ".ps1", ".bat", ".cmd",
  ".json", ".yaml", ".yml", ".toml", ".xml", ".html", ".css", ".scss",
  ".md", ".txt", ".sql", ".graphql", ".proto",
]);

/**
 * Extract keywords from a query string (lowercase, deduplicated, length >= 3).
 */
function extractKeywords(query) {
  const words = String(query || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s._-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3);
  return [...new Set(words)];
}

/**
 * Walk a directory tree, skipping SKIP_DIRS, yielding { fullPath, relPath }.
 */
function walkDir(dir, maxDepth = 10) {
  const results = [];
  const walk = (d, depth) => {
    if (depth > maxDepth || results.length >= 500) return;
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (results.length >= 500) break;
      const full = join(d, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) walk(full, depth + 1);
      } else if (ent.isFile()) {
        const ext = extname(ent.name).toLowerCase();
        if (SOURCE_EXTS.has(ext)) {
          results.push({ fullPath: full, relPath: relative(dir, full) });
        }
      }
    }
  };
  walk(resolve(dir), 0);
  return results;
}

/**
 * Quick keyword grep on a file — returns number of hits.
 */
function countKeywordHits(filePath, keywords) {
  try {
    const st = statSync(filePath);
    if (st.size > 512 * 1024) return 0;
    const content = readFileSync(filePath, "utf8").toLowerCase();
    let hits = 0;
    for (const kw of keywords) {
      let idx = 0;
      while ((idx = content.indexOf(kw, idx)) !== -1) {
        hits++;
        idx += kw.length;
        if (hits > 50) return hits; // cap
      }
    }
    return hits;
  } catch {
    return 0;
  }
}

/**
 * Score a file by filename match + keyword grep hits.
 */
function scoreFile(fileInfo, keywords) {
  let score = 0;
  const nameLower = basename(fileInfo.relPath).toLowerCase();
  const relLower = fileInfo.relPath.toLowerCase();

  for (const kw of keywords) {
    if (nameLower.includes(kw)) score += 10;
    if (relLower.includes(kw)) score += 5;
  }

  score += countKeywordHits(fileInfo.fullPath, keywords);
  return score;
}

/**
 * Read a bounded slice of a file (maxBytes).
 */
function readBounded(filePath, maxBytes = 12000) {
  try {
    const st = statSync(filePath);
    if (st.size <= maxBytes) return readFileSync(filePath, "utf8");
    const fd = openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(maxBytes);
      const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
      return buf.toString("utf8", 0, bytesRead);
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

/**
 * Normalize line endings for comparison (CRLF → LF).
 */
function normalizeEol(text) {
  return String(text || "").replace(/\r\n/g, "\n");
}

/**
 * Detect line ending style of a file.
 */
function detectEol(filePath) {
  try {
    const content = readFileSync(filePath, "utf8");
    return content.includes("\r\n") ? "\r\n" : "\n";
  } catch {
    return "\n";
  }
}

/**
 * Run syntax check on a file.
 */
function syntaxCheck(filePath) {
  const ext = extname(filePath).toLowerCase();
  if ([".js", ".mjs", ".cjs"].includes(ext)) {
    const res = spawnSync("node", ["--check", filePath], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000,
    });
    return { ok: res.status === 0, output: (res.stderr || res.stdout || "").trim() };
  }
  if (ext === ".py") {
    const pyBins = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
    for (const bin of pyBins) {
      const res = spawnSync(bin, ["-m", "py_compile", filePath], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 10000,
      });
      if (res.error && res.error.code === "ENOENT") continue;
      return { ok: res.status === 0, output: (res.stderr || res.stdout || "").trim() };
    }
    return { ok: true, output: "" };
  }
  return { ok: true, output: "" }; // no check for other types
}

/**
 * Parse a JSON response from the LLM, handling markdown code fences.
 */
function parseJsonResponse(text) {
  let cleaned = String(text || "").trim();
  // Strip markdown code fences
  const fenceMatch = cleaned.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/);
  if (fenceMatch) cleaned = fenceMatch[1].trim();
  // Try to find JSON object/array in the text
  const objMatch = cleaned.match(/\{[\s\S]*\}/);
  if (objMatch) cleaned = objMatch[0];
  try {
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

// ── 1. runLocalInvestigate ──────────────────────────────────────────────────

/**
 * Graphify-aware code investigation.
 *
 * @param {object} opts
 * @param {string} opts.query       – natural language question
 * @param {string} opts.dir         – root directory to investigate
 * @param {number} opts.maxFiles    – max files to send to LLM (default 6)
 * @param {number} opts.timeoutMs   – LLM timeout (default 17000)
 * @returns {Promise<{isError: boolean, text: string, filesAnalyzed: string[], usedGraphify: boolean}>}
 */
export async function runLocalInvestigate({
  query,
  dir,
  maxFiles = 6,
  timeoutMs = 17000,
} = {}) {
  if (!query || !dir) {
    return { isError: true, text: "runLocalInvestigate: query and dir are required", filesAnalyzed: [], usedGraphify: false };
  }

  const rootDir = resolve(dir);
  const keywords = extractKeywords(query);
  let usedGraphify = false;
  let graphHints = "";

  // ── Phase 1: Check graphify-out for zero-LLM hints ──
  const graphJsonPath = join(rootDir, "graphify-out", "graph.json");
  const graphReportPath = join(rootDir, "graphify-out", "GRAPH_REPORT.md");

  const graphFileHints = [];

  if (existsSync(graphJsonPath)) {
    try {
      const graphData = JSON.parse(readFileSync(graphJsonPath, "utf8"));
      const nodes = graphData.nodes || graphData.graph?.nodes || [];
      const edges = graphData.edges || graphData.graph?.edges || [];

      for (const node of nodes) {
        const name = String(node.name || node.label || node.id || "").toLowerCase();
        const file = String(node.file || node.filePath || node.path || "");
        const label = String(node.label || node.type || "");

        for (const kw of keywords) {
          if (name.includes(kw) || label.toLowerCase().includes(kw)) {
            graphFileHints.push({
              name: node.name || node.label || node.id,
              file,
              label,
              matchedKeyword: kw,
            });
            break;
          }
        }
      }

      // Also check edges for keyword matches
      for (const edge of edges) {
        const src = String(edge.source || edge.from || "").toLowerCase();
        const tgt = String(edge.target || edge.to || "").toLowerCase();
        for (const kw of keywords) {
          if (src.includes(kw) || tgt.includes(kw)) {
            const srcFile = String(edge.sourceFile || edge.fromFile || "");
            const tgtFile = String(edge.targetFile || edge.toFile || "");
            if (srcFile) graphFileHints.push({ name: edge.source, file: srcFile, label: "edge-source", matchedKeyword: kw });
            if (tgtFile) graphFileHints.push({ name: edge.target, file: tgtFile, label: "edge-target", matchedKeyword: kw });
            break;
          }
        }
      }

      if (graphFileHints.length > 0) {
        usedGraphify = true;
        graphHints = "\n\n=== GRAPHIFY HINTS (zero-LLM) ===\n";
        const seen = new Set();
        for (const h of graphFileHints.slice(0, 20)) {
          const key = `${h.name}:${h.file}`;
          if (seen.has(key)) continue;
          seen.add(key);
          graphHints += `- Node "${h.name}" (${h.label}) in ${h.file} [matched: ${h.matchedKeyword}]\n`;
        }
      }
    } catch {
      // graph.json parse failure — continue without graph hints
    }
  }

  if (existsSync(graphReportPath)) {
    try {
      const report = readFileSync(graphReportPath, "utf8");
      const reportLower = report.toLowerCase();
      const relevantLines = [];
      for (const line of report.split(/\r?\n/)) {
        const lineLower = line.toLowerCase();
        for (const kw of keywords) {
          if (lineLower.includes(kw)) {
            relevantLines.push(line.trim());
            break;
          }
        }
      }
      if (relevantLines.length > 0) {
        usedGraphify = true;
        graphHints += `\n=== GRAPH REPORT EXCERPTS ===\n${relevantLines.slice(0, 15).join("\n")}\n`;
      }
    } catch {
      // ignore
    }
  }

  // ── Phase 2: Walk directory and score files ──
  const allFiles = walkDir(rootDir);
  const scored = allFiles
    .map((f) => ({ ...f, score: scoreFile(f, keywords) }))
    .filter((f) => f.score > 0)
    .sort((a, b) => b.score - a.score);

  // Merge graphify file hints into scored list (boost their scores)
  const graphFiles = new Set();
  for (const h of graphFileHints) {
    if (h.file) {
      const absFile = resolve(rootDir, h.file);
      graphFiles.add(absFile);
    }
  }

  // Boost graph-referenced files
  for (const sf of scored) {
    if (graphFiles.has(sf.fullPath)) {
      sf.score += 20;
    }
  }

  // Add graph-referenced files that weren't in the walk results
  for (const gf of graphFiles) {
    if (existsSync(gf) && !scored.find((s) => s.fullPath === gf)) {
      const rel = relative(rootDir, gf);
      scored.push({ fullPath: gf, relPath: rel, score: 25 });
    }
  }

  // Re-sort after boosting
  scored.sort((a, b) => b.score - a.score);

  // Pick top maxFiles
  const selectedFiles = scored.slice(0, maxFiles).map((f) => f.fullPath);

  if (selectedFiles.length === 0) {
    return {
      isError: false,
      text: `No files matching query keywords found in ${rootDir}.${graphHints ? "\n\nGraph hints:\n" + graphHints : ""}`,
      filesAnalyzed: [],
      usedGraphify,
    };
  }

  // ── Phase 3: Call runLocalAide with selected files ──
  const prompt = "Question: " + query + graphHints;

  const result = await runLocalAide({
    files: selectedFiles,
    modeOverride: "investigate",
    timeoutMs,
    noAutoCompact: true,
    systemPrompt:
      "Answer with a tight <=1.2KB root-cause dossier citing exact file:line anchors and symbol names.",
    prompt,
  });

  return {
    ...result,
    filesAnalyzed: selectedFiles,
    usedGraphify,
  };
}

// ── 2. runLocalApplyPatch ───────────────────────────────────────────────────

/**
 * Batched Morph-style multi-file fast apply.
 *
 * @param {object} opts
 * @param {Array<{path: string, instruction: string, startLine?: number, endLine?: number, contextFiles?: string[]}>} opts.edits
 * @param {boolean} opts.syntaxCheck  – run syntax check after patching (default true)
 * @param {number} opts.timeoutMs     – LLM timeout per file (default 17500)
 * @returns {Promise<{isError: boolean, text: string}>}
 */
export async function runLocalApplyPatch({
  edits = [],
  syntaxCheck: enableSyntaxCheck = true,
  timeoutMs = 17500,
} = {}) {
  if (!Array.isArray(edits) || edits.length === 0) {
    return { isError: true, text: "runLocalApplyPatch: edits array is required and must not be empty" };
  }

  if (edits.length > 8) {
    return { isError: true, text: "runLocalApplyPatch: max 8 files per batch" };
  }

  const results = [];
  let totalAdded = 0;
  let totalRemoved = 0;
  let anyError = false;

  for (const edit of edits) {
    const { path: filePath, instruction, startLine, endLine, contextFiles = [] } = edit;

    if (!filePath || !instruction) {
      results.push({ path: filePath || "(unknown)", status: "error", detail: "missing path or instruction" });
      anyError = true;
      continue;
    }

    const absPath = resolve(filePath);

    // Read original file (or line slice)
    let originalContent = "";
    let eol = "\n";
    let fileExists = false;

    if (existsSync(absPath)) {
      fileExists = true;
      eol = detectEol(absPath);
      originalContent = readFileSync(absPath, "utf8");
    }

    // Build context from contextFiles
    let contextBlock = "";
    for (const cf of contextFiles) {
      const cfAbs = resolve(cf);
      if (existsSync(cfAbs)) {
        const cfContent = readBounded(cfAbs, 4000);
        contextBlock += `\n=== CONTEXT FILE: ${cf} ===\n${cfContent}\n`;
      }
    }

    // Build the prompt for the LLM
    const lineRange = startLine && endLine
      ? `lines ${startLine}-${endLine}`
      : startLine
        ? `from line ${startLine}`
        : endLine
          ? `up to line ${endLine}`
          : "the full file";

    const originalSlice = fileExists
      ? (startLine || endLine
          ? originalContent.split(/\r?\n/).slice(
              (startLine || 1) - 1,
              endLine || undefined
            ).join("\n")
          : originalContent
        )
      : "(file does not exist yet)";

    const systemPrompt = `You are a precise code editor. Output ONLY valid JSON with this exact shape:
{"summary":"brief description of changes","edits":[{"target":"exact verbatim text to find in the file","replacement":"new text to replace it with"}]}
Rules:
- "target" must be an exact substring of the original file content (including whitespace/indentation)
- Each edit replaces exactly one occurrence of "target" with "replacement"
- If the file doesn't exist, use target="" and replacement=full file content
- Keep changes minimal and focused on the instruction
- Output ONLY the JSON object, no markdown fences, no explanation`;

    const userPrompt = `File: ${filePath} (${lineRange})
Instruction: ${instruction}
${contextBlock}
=== ORIGINAL CONTENT ===
${originalSlice.slice(0, 30000)}
=== END ORIGINAL ===

Apply the instruction. Output strict JSON.`;

    const llmResult = await runLocalAide({
      modeOverride: "edit",
      timeoutMs,
      noAutoCompact: true,
      systemPrompt,
      prompt: userPrompt,
    });

    if (llmResult.isError) {
      results.push({ path: filePath, status: "error", detail: llmResult.text });
      anyError = true;
      continue;
    }

    // Parse the LLM response
    const parsed = parseJsonResponse(llmResult.text);
    if (!parsed || !Array.isArray(parsed.edits)) {
      results.push({ path: filePath, status: "error", detail: "LLM returned invalid JSON or missing edits array" });
      anyError = true;
      continue;
    }

    // Validate all targets exist verbatim before writing
    let workingContent = fileExists ? originalContent : "";
    // Apply all edits using pure LF-normalized patch engine (prevents CRLF offset skew and \r\r\n)
    let finalContent = originalContent;
    let validationErrors = [];
    const fullReplaceIdx = parsed.edits.findIndex((e) => e && typeof e.target === "string" && e.target === "");
    if (fullReplaceIdx >= 0) {
      const repl = parsed.edits[fullReplaceIdx].replacement;
      if (typeof repl !== "string") {
        validationErrors.push(`edit[${fullReplaceIdx}]: replacement must be string`);
      } else {
        const rest = parsed.edits.slice(fullReplaceIdx + 1);
        finalContent = eol === "\r\n"
          ? repl.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n")
          : repl.replace(/\r\n/g, "\n");
        if (rest.length > 0) {
          const applied = applyTextPatches(finalContent, rest);
          if (!applied.ok) {
            validationErrors = applied.errors;
          } else {
            finalContent = applied.content;
          }
        }
      }
    } else {
      const applied = applyTextPatches(originalContent, parsed.edits);
      if (!applied.ok) {
        validationErrors = applied.errors;
      } else {
        finalContent = applied.content;
      }
    }

    if (validationErrors.length > 0) {
      results.push({
        path: filePath,
        status: "error",
        detail: `Target validation failed: ${validationErrors.join("; ")}`,
      });
      anyError = true;
      continue;
    }

    // Write the file and roll back if syntax check fails
    try {
      const dir = join(absPath, "..");
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

      writeFileSync(absPath, finalContent, "utf8");

      // Count added/removed lines
      const origLines = fileExists ? originalContent.split(/\r?\n/).length : 0;
      const newLines = finalContent.split(/\r?\n/).length;
      const added = Math.max(0, newLines - origLines);
      const removed = Math.max(0, origLines - newLines);

      // Syntax check
      let syntaxOk = true;
      let syntaxOutput = "";
      if (enableSyntaxCheck) {
        const check = syntaxCheck(absPath);
        syntaxOk = check.ok;
        syntaxOutput = check.output;
      }

      if (!syntaxOk) {
        try {
          if (fileExists) writeFileSync(absPath, originalContent, "utf8");
          else unlinkSync(absPath);
        } catch {}
        results.push({
          path: filePath,
          status: "syntax-error",
          detail: `Syntax check failed (rolled back): ${syntaxOutput}`,
          added: 0,
          removed: 0,
        });
        anyError = true;
      } else {
        totalAdded += added;
        totalRemoved += removed;
        results.push({
          path: filePath,
          status: "patched",
          detail: parsed.summary || "applied",
          added,
          removed,
        });
      }
    } catch (err) {
      results.push({
        path: filePath,
        status: "error",
        detail: `Write failed: ${err.message}`,
      });
      anyError = true;
    }
  }

  // Build compact summary (<=600B)
  const patchedFiles = results.filter((r) => r.status === "patched");
  const errorFiles = results.filter((r) => r.status !== "patched");

  let summary = `PATCHED ${patchedFiles.length} file(s): `;
  summary += patchedFiles.map((r) => `${basename(r.path)} +${r.added}/-${r.removed}`).join(", ");
  if (errorFiles.length > 0) {
    summary += ` | ERRORS: ${errorFiles.map((r) => `${basename(r.path)}: ${r.detail.slice(0, 60)}`).join("; ")}`;
  }

  // Truncate to 600 bytes
  if (Buffer.byteLength(summary, "utf8") > 600) {
    summary = summary.slice(0, 580) + "...";
  }

  return {
    isError: anyError,
    text: summary,
  };
}

// ── 3. runLocalTestFixLoop ──────────────────────────────────────────────────

/**
 * Closed-loop local test-and-fix runner.
 *
 * @param {object} opts
 * @param {string} opts.command    – test command to run
 * @param {string} opts.cwd        – working directory
 * @param {string[]} opts.files    – files the LLM may edit
 * @param {number} opts.maxIters   – max fix iterations (default 4)
 * @param {number} opts.timeoutMs  – LLM timeout per iteration (default 55000)
 * @returns {Promise<{isError: boolean, text: string}>}
 */
export async function runLocalTestFixLoop({
  command,
  cwd,
  files = [],
  maxIters = 4,
  timeoutMs = 55000,
} = {}) {
  if (!command || !cwd) {
    return { isError: true, text: "runLocalTestFixLoop: command and cwd are required" };
  }

  const workDir = resolve(cwd);
  const normKey = (p) => (process.platform === "win32" ? resolve(workDir, p).toLowerCase() : resolve(workDir, p));
  const allowedFiles = new Set(files.map((f) => normKey(f)));

  // ── Iteration 0: Run the command ──
  const runCmd = (cmd, dir) => {
    const isWin = process.platform === "win32";
    const shell = isWin ? "powershell.exe" : "/bin/sh";
    const shellArgs = isWin ? ["-NoProfile", "-Command", cmd] : ["-c", cmd];
    const res = spawnSync(shell, shellArgs, {
      cwd: dir,
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
    });
    const out = `${res.stdout || ""}${res.stderr ? "\n" + res.stderr : ""}`.trim();
    return { code: typeof res.status === "number" ? res.status : 1, out };
  };

  let { code, out } = runCmd(command, workDir);

  if (code === 0) {
    return {
      isError: false,
      text: `PASS on iter 1 (0 edits needed). Command: ${command}`,
    };
  }

  // ── Fix loop ──
  let iterations = 0;
  const changedFiles = new Set();
  let lastError = out;

  while (iterations < maxIters && code !== 0) {
    iterations++;

    // Build file contents for the LLM
    const fileBlocks = [];
    for (const f of files) {
      const absF = resolve(workDir, f);
      if (existsSync(absF)) {
        const content = readBounded(absF, 8000);
        fileBlocks.push(`=== FILE: ${f} ===\n${content}`);
      }
    }

    // Truncate error output to last 6KB
    const errorTail = lastError.length > 6000
      ? "...(truncated)\n" + lastError.slice(-6000)
      : lastError;

    const systemPrompt = `You are a test-fix assistant. Output ONLY valid JSON:
{"summary":"brief description of the fix","fileEdits":[{"path":"relative/file/path","target":"exact verbatim text to find","replacement":"new text"}]}
Rules:
- "target" must be an exact substring of the file content
- Only edit files listed in the provided file list
- Keep changes minimal to fix the test failure
- Output ONLY the JSON object, no markdown fences`;

    const userPrompt = `Test command: ${command}
Exit code: ${code}
Error output (last 6KB):
${errorTail}

${fileBlocks.join("\n\n")}

Analyze the test failure and provide the minimal fix. Output strict JSON.`;

    const llmResult = await runLocalAide({
      modeOverride: "test-fix",
      timeoutMs,
      noAutoCompact: true,
      systemPrompt,
      prompt: userPrompt,
    });

    if (llmResult.isError) {
      return {
        isError: true,
        text: `FAIL after ${iterations} iteration(s): LLM error: ${llmResult.text}`,
      };
    }

    const parsed = parseJsonResponse(llmResult.text);
    if (!parsed || !Array.isArray(parsed.fileEdits)) {
      return {
        isError: true,
        text: `FAIL after ${iterations} iteration(s): LLM returned invalid JSON`,
      };
    }

    // Apply edits atomically
    let editsApplied = 0;
    for (const fileEdit of parsed.fileEdits) {
      const { path: editPath, target, replacement } = fileEdit;
      if (!editPath || typeof target !== "string" || typeof replacement !== "string") continue;

      const absEditPath = resolve(workDir, editPath);
      const relToWork = relative(workDir, absEditPath);
      const insideWorkDir = Boolean(relToWork) && !relToWork.startsWith("..") && !isAbsolute(relToWork);

      // Validate: if explicit files list provided, enforce it (case-insensitive on Windows); otherwise require inside workDir
      const isAllowed = allowedFiles.size > 0
        ? allowedFiles.has(normKey(editPath))
        : insideWorkDir;

      if (!isAllowed) continue;
      if (!existsSync(absEditPath)) continue;

      const content = readFileSync(absEditPath, "utf8");
      const applied = applyTextPatches(content, [{ target, replacement }]);
      if (!applied.ok) continue;

      writeFileSync(absEditPath, applied.content, "utf8");
      changedFiles.add(editPath);
      editsApplied++;
    }

    if (editsApplied === 0) {
      return {
        isError: true,
        text: `FAIL after ${iterations} iteration(s): no valid edits could be applied. Last error:\n${errorTail.slice(0, 500)}`,
      };
    }

    // Re-run the command
    const rerun = runCmd(command, workDir);
    code = rerun.code;
    lastError = rerun.out;
  }

  if (code === 0) {
    const filesList = [...changedFiles].join(", ");
    return {
      isError: false,
      text: `PASS after ${iterations} iteration(s). Files changed: ${filesList}. Command: ${command}`,
    };
  }

  // Still failing after maxIters
  const filesList = [...changedFiles].join(", ");
  return {
    isError: true,
    text: `FAIL after ${iterations} iteration(s) (max ${maxIters}). Files changed: ${filesList || "(none)"}. Last error:\n${lastError.slice(0, 800)}`,
  };
}

// ── 4. runLocalCodeReview ───────────────────────────────────────────────────

/**
 * Git diff review with optional auto-fix.
 *
 * @param {object} opts
 * @param {string} opts.repoDir   – git repository directory
 * @param {boolean} opts.staged   – review staged changes only (default false)
 * @param {boolean} opts.autoFix  – apply mechanical fixes (default false)
 * @param {string} opts.focus     – focus area for review (default "")
 * @param {number} opts.timeoutMs – LLM timeout (default 17500)
 * @returns {Promise<{isError: boolean, text: string}>}
 */
export async function runLocalCodeReview({
  repoDir,
  staged = false,
  autoFix = false,
  focus = "",
  timeoutMs = 17500,
} = {}) {
  if (!repoDir) {
    return { isError: true, text: "runLocalCodeReview: repoDir is required" };
  }

  const workDir = resolve(repoDir);

  // Check if directory exists
  if (!existsSync(workDir)) {
    return { isError: true, text: `runLocalCodeReview: directory does not exist: ${workDir}` };
  }

  // ── Get git diff ──
  const gitArgs = ["-C", workDir, "diff"];
  if (staged) gitArgs.push("--staged");

  let diffOutput = "";
  try {
    const gitRes = spawnSync("git", gitArgs, {
      encoding: "utf8",
      windowsHide: true,
      timeout: 20000,
    });
    // Check if git itself failed (not just empty diff)
    if (gitRes.error || (gitRes.status !== 0 && gitRes.status !== 1)) {
      const errMsg = gitRes.stderr || gitRes.error?.message || "git failed";
      return { isError: true, text: `runLocalCodeReview: git diff failed: ${errMsg}` };
    }
    diffOutput = gitRes.stdout?.trim() || "";
  } catch (err) {
    return { isError: true, text: `runLocalCodeReview: git diff failed: ${err.message}` };
  }

  if (!diffOutput) {
    return {
      isError: false,
      text: `No ${staged ? "staged " : ""}changes to review in ${workDir}.`,
    };
  }

  // ── Extract changed file list ──
  const changedFiles = new Set();
  for (const line of diffOutput.split(/\r?\n/)) {
    // diff --git a/path b/path
    const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (match) {
      changedFiles.add(match[2]);
    }
    // Also check +++ b/path
    const plusMatch = line.match(/^\+\+\+ b\/(.+)$/);
    if (plusMatch) {
      changedFiles.add(plusMatch[1]);
    }
  }

  // Truncate diff to reasonable size
  let truncatedDiff = diffOutput;
  if (truncatedDiff.length > 20000) {
    truncatedDiff = truncatedDiff.slice(0, 20000) + "\n...(truncated)";
  }

  // ── Call LLM for review ──
  const focusNote = focus ? `\nFocus area: ${focus}` : "";

  const systemPrompt = `You are a senior code reviewer. Analyze the git diff for:
- Real bugs and logic errors
- Security vulnerabilities
- Regression risks
- Edge cases and error handling gaps
- Performance issues

Output findings as a concise list (<=800 bytes total). For each finding, cite the exact file:line and describe the issue. If no issues found, say "No significant issues found."
${autoFix ? "After the review, if there are mechanical fixes (typos, missing null checks, etc.), output a JSON block at the end with: {\"fixes\":[{\"path\":\"...\",\"target\":\"...\",\"replacement\":\"...\"}]}" : ""}`;

  const userPrompt = `Review this ${staged ? "staged " : ""}git diff:${focusNote}

=== GIT DIFF ===
${truncatedDiff}
=== END DIFF ===

Changed files: ${[...changedFiles].join(", ") || "(unknown)"}`;

  const reviewResult = await runLocalAide({
    modeOverride: "review",
    timeoutMs,
    noAutoCompact: true,
    systemPrompt,
    prompt: userPrompt,
  });

  if (reviewResult.isError) {
    return reviewResult;
  }

  let finalText = reviewResult.text;

  // ── Auto-fix if requested ──
  if (autoFix) {
    // Extract balanced JSON object containing "fixes" (handles ] inside code strings)
    const extractFixesJson = (text) => {
      const marker = text.indexOf('"fixes"');
      if (marker < 0) return null;
      const start = text.lastIndexOf("{", marker);
      if (start < 0) return null;
      let depth = 0;
      let inStr = false;
      let esc = false;
      for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inStr) {
          if (esc) { esc = false; continue; }
          if (ch === "\\") { esc = true; continue; }
          if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') { inStr = true; continue; }
        if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) return text.slice(start, i + 1);
        }
      }
      return null;
    };
    const jsonBlock = extractFixesJson(finalText);
    if (jsonBlock) {
      try {
        const fixData = JSON.parse(jsonBlock);
        if (Array.isArray(fixData.fixes) && fixData.fixes.length > 0) {
          const rootAbs = resolve(workDir);
          const safeFixes = fixData.fixes.filter((f) => {
            if (!f || typeof f.path !== "string" || !f.path.trim()) return false;
            const rel = relative(rootAbs, resolve(rootAbs, f.path));
            return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
          });
          if (safeFixes.length === 0) {
            finalText += "\n\n=== AUTO-FIX SKIPPED: no fixes with in-repo paths ===";
          } else {
            const directApplied = [];
            const fallbackEdits = [];
            for (const f of safeFixes) {
              const absTarget = resolve(rootAbs, f.path);
              if (
                existsSync(absTarget) &&
                typeof f.target === "string" &&
                f.target.length > 0 &&
                typeof f.replacement === "string"
              ) {
                const orig = readFileSync(absTarget, "utf8");
                const patched = applyTextPatches(orig, [{ target: f.target, replacement: f.replacement }]);
                if (patched.ok) {
                  writeFileSync(absTarget, patched.content, "utf8");
                  const syn = syntaxCheck(absTarget);
                  if (!syn.ok) {
                    writeFileSync(absTarget, orig, "utf8");
                    directApplied.push(`${f.path}: syntax-error (rolled back)`);
                  } else {
                    directApplied.push(`${f.path}: patched`);
                  }
                  continue;
                }
              }
              fallbackEdits.push({
                path: absTarget,
                instruction: `Apply mechanical fix replacing ${JSON.stringify(String(f.target ?? "").slice(0, 120))} with ${JSON.stringify(String(f.replacement ?? "").slice(0, 120))}`,
              });
            }
            if (fallbackEdits.length > 0) {
              const patchResult = await runLocalApplyPatch({
                edits: fallbackEdits,
                syntaxCheck: true,
                timeoutMs,
              });
              directApplied.push(patchResult.text);
            }
            finalText += `\n\n=== AUTO-FIX RESULTS ===\n${directApplied.join("\n")}`;
          }
        }
      } catch {
        finalText += "\n\n=== AUTO-FIX SKIPPED: fixes JSON was malformed ===";
      }
    }
  }

  // Truncate to <=800B for the review portion
  const reviewBytes = Buffer.byteLength(finalText, "utf8");
  if (reviewBytes > 800 && !autoFix) {
    finalText = finalText.slice(0, 780) + "...";
  }

  return {
    isError: false,
    text: finalText,
  };
}