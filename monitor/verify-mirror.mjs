#!/usr/bin/env node
/**
 * Cryptographic SHA-256 mirror parity verifier.
 * Validates N:\Local aides (or --target) against mirror-manifest.json in the
 * canonical git repo: zero missing files, zero SHA-256 drift, zero stale
 * unlisted files in managedDirs, and valid mirror-checksums.json.
 *
 * Usage:
 *   node monitor/verify-mirror.mjs [--target "N:\\Local aides"] [--allow-missing-nas] [--json]
 */

import crypto from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");
const DEFAULT_TARGET = "N:\\Local aides";

function argVal(argv, flag, def = "") {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("--")) return argv[idx + 1];
  const prefix = `${flag}=`;
  const hit = argv.find((a) => String(a).startsWith(prefix));
  return hit ? hit.slice(prefix.length) : def;
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(readFileSync(filePath));
  return hash.digest("hex");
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

export function verifyMirror({ rootDir = ROOT_DIR, targetDir = DEFAULT_TARGET } = {}) {
  const manifestPath = join(rootDir, "mirror-manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, ""));

  if (!existsSync(targetDir)) {
    return {
      ok: false,
      nasMissing: true,
      targetDir,
      checked: 0,
      missing: [],
      drifted: [],
      stale: [],
      checksumErrors: [`Mirror target not reachable: ${targetDir}`],
    };
  }

  const expected = new Set();
  const missing = [];
  const drifted = [];
  const stale = [];
  const checksumErrors = [];
  let checked = 0;

  for (const rel of manifest.files || []) expected.add(rel);
  for (const rel of manifest.optionalFiles || []) {
    if (existsSync(join(rootDir, rel))) expected.add(rel);
  }

  const checksumsPath = join(targetDir, "mirror-checksums.json");
  let checksumsDoc = null;
  if (!existsSync(checksumsPath)) {
    checksumErrors.push("Missing mirror-checksums.json on mirror target");
  } else {
    try {
      checksumsDoc = JSON.parse(readFileSync(checksumsPath, "utf8").replace(/^\uFEFF/, ""));
    } catch (err) {
      checksumErrors.push(`Invalid mirror-checksums.json: ${err.message}`);
    }
  }

  for (const rel of [...expected].sort()) {
    const src = join(rootDir, rel);
    const dst = join(targetDir, rel);
    if (!existsSync(src)) {
      missing.push(`repo:${rel}`);
      continue;
    }
    if (!existsSync(dst)) {
      missing.push(rel);
      continue;
    }
    checked++;
    const srcHash = sha256File(src);
    const dstHash = sha256File(dst);
    if (srcHash !== dstHash) {
      drifted.push(rel);
    }
    if (checksumsDoc?.files) {
      const rec = checksumsDoc.files[rel];
      if (!rec || rec.sha256 !== srcHash) {
        checksumErrors.push(`checksum-mismatch:${rel}`);
      }
    }
  }

  for (const managedDir of manifest.managedDirs || []) {
    const dirAbs = join(targetDir, managedDir);
    if (!existsSync(dirAbs)) continue;
    for (const rel of walkFiles(dirAbs, managedDir)) {
      if (!expected.has(rel)) {
        stale.push(rel);
      }
    }
  }

  const ok = missing.length === 0 && drifted.length === 0 && stale.length === 0 && checksumErrors.length === 0;
  return { ok, nasMissing: false, targetDir, checked, missing, drifted, stale, checksumErrors };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2);
  const targetDir = argVal(argv, "--target", DEFAULT_TARGET);
  const allowMissing = argv.includes("--allow-missing-nas");
  const jsonOut = argv.includes("--json");

  const res = verifyMirror({ rootDir: ROOT_DIR, targetDir });
  if (jsonOut) {
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
  } else if (res.nasMissing && allowMissing) {
    console.log(`MIRROR_SKIPPED_OFFLINE target="${res.targetDir}"`);
  } else if (res.ok) {
    console.log(`MIRROR_VERIFIED_OK (${res.checked} files SHA-256 matched at ${res.targetDir})`);
  } else {
    console.error(`MIRROR_VERIFICATION_FAILED target="${res.targetDir}"`);
    if (res.missing.length) console.error("  Missing:", res.missing.join(", "));
    if (res.drifted.length) console.error("  Drifted (SHA-256):", res.drifted.join(", "));
    if (res.stale.length) console.error("  Stale unlisted:", res.stale.join(", "));
    if (res.checksumErrors.length) console.error("  Checksums:", res.checksumErrors.join(", "));
  }

  if (res.nasMissing && allowMissing) process.exit(0);
  process.exit(res.ok ? 0 : 1);
}
