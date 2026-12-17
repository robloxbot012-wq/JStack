#!/usr/bin/env node
/**
 * Idempotent, atomic, SHA-256 verified repo-to-NAS mirror publisher.
 * Reads mirror-manifest.json (single source of truth), copies changed/missing
 * files via temp-file + atomic rename, optionally prunes unlisted stale files
 * in managedDirs, and writes mirror-checksums.json.
 *
 * Usage:
 *   node scripts/sync-to-nas.mjs [--target "N:\\Local aides"] [--dry-run] [--prune]
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT_DIR, writeFileAtomic } from "./runtime-config.mjs";

export const DEFAULT_NAS_TARGET = "N:\\Local aides";
export const MANIFEST_PATH = join(ROOT_DIR, "mirror-manifest.json");

function argVal(argv, flag, def = "") {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("--")) return argv[idx + 1];
  const prefix = `${flag}=`;
  const hit = argv.find((a) => String(a).startsWith(prefix));
  return hit ? hit.slice(prefix.length) : def;
}

export function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(readFileSync(filePath));
  return hash.digest("hex");
}

export function loadMirrorManifest(rootDir = ROOT_DIR) {
  const p = join(rootDir, "mirror-manifest.json");
  return JSON.parse(readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
}

function walkFiles(baseDir, relPrefix = "") {
  const out = [];
  if (!existsSync(baseDir)) return out;
  for (const ent of readdirSync(baseDir, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    const abs = join(baseDir, ent.name);
    if (ent.isDirectory()) {
      out.push(...walkFiles(abs, rel));
    } else if (ent.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function copyAtomic(src, dst) {
  mkdirSync(dirname(dst), { recursive: true });
  const tmp = `${dst}.${process.pid}.${Date.now()}.tmp`;
  try {
    copyFileSync(src, tmp);
    renameSync(tmp, dst);
  } catch (err) {
    try { unlinkSync(tmp); } catch {}
    throw err;
  }
}

function getGitHead(rootDir) {
  try {
    return execFileSync("git", ["-C", rootDir, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    }).trim();
  } catch {
    return "unknown";
  }
}

export function syncMirror({
  rootDir = ROOT_DIR,
  targetDir = DEFAULT_NAS_TARGET,
  dryRun = false,
  prune = false,
} = {}) {
  const manifest = loadMirrorManifest(rootDir);
  if (!existsSync(targetDir)) {
    if (dryRun) {
      throw new Error(`Mirror target does not exist: ${targetDir}`);
    }
    mkdirSync(targetDir, { recursive: true });
  }

  const desired = new Set();
  const missingSource = [];
  const copied = [];
  const unchanged = [];
  const pruned = [];
  const checksums = {};

  for (const rel of manifest.files || []) {
    const src = join(rootDir, rel);
    if (!existsSync(src)) {
      missingSource.push(rel);
      continue;
    }
    desired.add(rel);
  }
  for (const rel of manifest.optionalFiles || []) {
    const src = join(rootDir, rel);
    if (existsSync(src)) {
      desired.add(rel);
    }
  }

  if (missingSource.length > 0) {
    throw new Error(`Required source files missing in repo: ${missingSource.join(", ")}`);
  }

  for (const rel of [...desired].sort()) {
    const src = join(rootDir, rel);
    const dst = join(targetDir, rel);
    const srcHash = sha256File(src);
    const srcBytes = statSync(src).size;
    checksums[rel] = { sha256: srcHash, bytes: srcBytes };

    let needsCopy = true;
    if (existsSync(dst)) {
      try {
        if (sha256File(dst) === srcHash) needsCopy = false;
      } catch {}
    }

    if (needsCopy) {
      if (!dryRun) {
        copyAtomic(src, dst);
        const verifyHash = sha256File(dst);
        if (verifyHash !== srcHash) {
          throw new Error(`SHA-256 verification failed after copying ${rel}`);
        }
      }
      copied.push(rel);
    } else {
      unchanged.push(rel);
    }
  }

  // Prune stale unlisted files in managedDirs
  if (prune) {
    for (const managedDir of manifest.managedDirs || []) {
      const dirAbs = join(targetDir, managedDir);
      if (!existsSync(dirAbs)) continue;
      for (const rel of walkFiles(dirAbs, managedDir)) {
        if (!desired.has(rel)) {
          if (!dryRun) {
            try { unlinkSync(join(targetDir, rel)); } catch {}
          }
          pruned.push(rel);
        }
      }
    }
  }

  const checksumDoc = {
    schemaVersion: 1,
    generatedUtc: new Date().toISOString(),
    gitHead: getGitHead(rootDir),
    files: checksums,
  };
  if (!dryRun) {
    writeFileAtomic(join(targetDir, "mirror-checksums.json"), JSON.stringify(checksumDoc, null, 2) + "\n");
  }

  return { targetDir, dryRun, prune, copied, unchanged, pruned, total: desired.size };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2);
  const targetDir = argVal(argv, "--target", DEFAULT_NAS_TARGET);
  const dryRun = argv.includes("--dry-run");
  const prune = argv.includes("--prune");

  try {
    const res = syncMirror({ rootDir: ROOT_DIR, targetDir, dryRun, prune });
    console.log(
      `SYNC_TO_NAS_OK target="${res.targetDir}" total=${res.total} copied=${res.copied.length} unchanged=${res.unchanged.length} pruned=${res.pruned.length}${dryRun ? " (dry-run)" : ""}`
    );
    if (res.copied.length > 0) console.log("  copied:", res.copied.join(", "));
    if (res.pruned.length > 0) console.log("  pruned:", res.pruned.join(", "));
  } catch (err) {
    console.error("SYNC_TO_NAS_FAILED:", err?.message || String(err));
    process.exit(1);
  }
}
