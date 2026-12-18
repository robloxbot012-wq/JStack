#!/usr/bin/env node
// J-Stack installer. Implemented so far: --check-local, --parity.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadHosts } from "./lib/hosts.mjs";
import { loadLocalConfig, REPO_ROOT } from "./lib/local-config.mjs";
import { renderParity } from "./lib/parity.mjs";

const args = process.argv.slice(2);

function main() {
  if (args.includes("--check-local")) {
    const cfg = loadLocalConfig();
    console.log(`jstack.local.json OK (model ${cfg.localAide.model}, hosts ${Object.keys(cfg.hosts).join(", ")})`);
    return;
  }
  if (args.includes("--parity")) {
    const doc = loadHosts();
    const path = join(REPO_ROOT, "PARITY.md");
    writeFileSync(path, renderParity(doc));
    console.log(`Wrote ${path} (${doc.hosts.length} hosts, ${doc.hooks.length} hook bindings)`);
    return;
  }
  console.error("Usage: node scripts/install.mjs --check-local | --parity");
  process.exitCode = 2;
}

try {
  main();
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
