#!/usr/bin/env node
// Unified idempotent J-Stack installer across Antigravity, Cursor, Claude Code, and Codex.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadHosts } from "./lib/hosts.mjs";
import { HOST_IDS, loadLocalConfig, REPO_ROOT } from "./lib/local-config.mjs";
import { applyPlan, planHost, rollbackHost, verifyHost } from "./lib/ops.mjs";
import { renderParity } from "./lib/parity.mjs";

const USAGE = [
  "Usage: node scripts/install.mjs [options]",
  "  --target <antigravity|cursor|claude|codex|all>  Install or verify target host(s)",
  "  --dry-run                                       Print planned ops without writing",
  "  --verify                                        Validate installed files for --target",
  "  --rollback <host> [--to <ts>]                   Restore host from manifest backup",
  "  --home <dir>                                    Sandbox override for all host homes + ~/.jstack",
  "  --parity                                        Regenerate PARITY.md from hosts.json",
  "  --check-local                                   Validate jstack.local.json",
  "  --json                                          Print JSON summary",
].join("\n");

function parseArgs(argv) {
  const opts = {
    target: null,
    dryRun: false,
    verify: false,
    rollback: null,
    to: null,
    home: null,
    parity: false,
    checkLocal: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--check-local") opts.checkLocal = true;
    else if (a === "--parity") opts.parity = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--verify") opts.verify = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--target" && argv[i + 1]) opts.target = argv[++i];
    else if (a.startsWith("--target=")) opts.target = a.slice("--target=".length);
    else if (a === "--rollback" && argv[i + 1]) opts.rollback = argv[++i];
    else if (a.startsWith("--rollback=")) opts.rollback = a.slice("--rollback=".length);
    else if (a === "--to" && argv[i + 1]) opts.to = argv[++i];
    else if (a.startsWith("--to=")) opts.to = a.slice("--to=".length);
    else if (a === "--home" && argv[i + 1]) opts.home = argv[++i];
    else if (a.startsWith("--home=")) opts.home = a.slice("--home=".length);
    else throw new Error(`Unknown or incomplete argument: ${a}\n${USAGE}`);
  }
  return opts;
}

function resolveTargets(targetStr) {
  if (!targetStr) throw new Error(`--target is required.\n${USAGE}`);
  if (targetStr === "all") return [...HOST_IDS];
  const list = targetStr.split(",").map((s) => s.trim()).filter(Boolean);
  for (const id of list) {
    if (!HOST_IDS.includes(id)) throw new Error(`Unknown host target: ${id} (expected one of ${HOST_IDS.join(", ")}, all)`);
  }
  return [...new Set(list)];
}

function formatOpSummary(op) {
  if (op.kind === "move") return `move ${op.from} -> backup/${op.toRelBackup}`;
  if (op.kind === "unlink-junction") return `unlink-junction ${op.path}`;
  if (op.kind === "remove") return `remove(${op.reason || "managed"}) ${op.path}`;
  if (op.kind === "merge-json") return `merge-json(${op.pointer}) ${op.path}`;
  if (op.kind === "block") return `block(${op.marker}) ${op.path}`;
  return `${op.kind} ${op.path}`;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.checkLocal) {
    const cfg = loadLocalConfig();
    console.log(`jstack.local.json OK (model ${cfg.localAide.model}, hosts ${Object.keys(cfg.hosts).join(", ")})`);
    return;
  }

  if (opts.parity) {
    const doc = loadHosts();
    const path = join(REPO_ROOT, "PARITY.md");
    writeFileSync(path, renderParity(doc));
    console.log(`Wrote ${path} (${doc.hosts.length} hosts, ${doc.hooks.length} hook bindings)`);
    return;
  }

  if (opts.rollback) {
    const targets = opts.rollback === "all" ? [...HOST_IDS] : [opts.rollback];
    for (const id of targets) {
      if (!HOST_IDS.includes(id)) throw new Error(`Unknown rollback host: ${id}`);
    }
    const localCfg = loadLocalConfig();
    const results = targets.map((id) => rollbackHost(id, localCfg, { homeOverride: opts.home, to: opts.to }));
    if (opts.json) {
      console.log(JSON.stringify({ rollback: results }, null, 2));
    } else {
      for (const r of results) {
        console.log(`Rolled back ${r.host}: ${r.rolledBackOps} op(s) restored from ${r.backupDir}`);
      }
    }
    return;
  }

  if (opts.verify) {
    const targets = resolveTargets(opts.target);
    const hostsDoc = loadHosts();
    const localCfg = loadLocalConfig();
    const results = targets.map((id) => verifyHost(id, hostsDoc, localCfg, { homeOverride: opts.home }));
    const ok = results.every((r) => r.ok);
    if (opts.json) {
      console.log(JSON.stringify({ ok, results }, null, 2));
    } else {
      for (const r of results) {
        const stats = r.checks.map((c) => `${c.name}=${c.count}`).join(", ");
        console.log(`[${r.ok ? "OK" : "FAIL"}] ${r.host} (${stats})`);
        for (const e of r.errors) console.error(`  - ${e}`);
      }
    }
    if (!ok) process.exitCode = 1;
    return;
  }

  if (opts.target) {
    const targets = resolveTargets(opts.target);
    const hostsDoc = loadHosts();
    const localCfg = loadLocalConfig();
    const summaries = [];

    for (const hostId of targets) {
      const plan = planHost(hostId, hostsDoc, localCfg, { repoRoot: REPO_ROOT, homeOverride: opts.home });
      if (opts.dryRun) {
        summaries.push({
          host: hostId,
          dryRun: true,
          opCount: plan.ops.length,
          registryChanges: plan.registry.length,
          pipChange: Boolean(plan.pip),
          warnings: plan.warnings,
          ops: plan.ops.map(formatOpSummary),
        });
      } else {
        const res = applyPlan(plan);
        summaries.push({
          host: hostId,
          dryRun: false,
          opCount: res.applied,
          skipped: res.skipped,
          backupDir: res.backupDir,
          manifestPath: res.manifestPath,
          warnings: res.warnings,
        });
      }
    }

    if (opts.json) {
      console.log(JSON.stringify({ results: summaries }, null, 2));
    } else {
      for (const s of summaries) {
        if (s.dryRun) {
          console.log(`[dry-run] ${s.host}: ${s.opCount} op(s)${s.registryChanges ? `, ${s.registryChanges} registry` : ""}${s.pipChange ? ", pip editable" : ""}`);
          for (const line of s.ops.slice(0, 20)) console.log(`  ${line}`);
          if (s.ops.length > 20) console.log(`  ... and ${s.ops.length - 20} more op(s)`);
        } else if (s.skipped) {
          console.log(`[up-to-date] ${s.host}: 0 ops`);
        } else {
          console.log(`[installed] ${s.host}: ${s.opCount} op(s) (backup: ${s.backupDir})`);
        }
        for (const w of s.warnings || []) console.warn(`  [warn] ${w}`);
      }
    }
    return;
  }

  console.error(USAGE);
  process.exitCode = 2;
}

try {
  main();
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
