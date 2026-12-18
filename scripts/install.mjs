#!/usr/bin/env node
// J-Stack installer. Implemented so far: --check-local.
import { loadLocalConfig } from "./lib/local-config.mjs";

const args = process.argv.slice(2);

function main() {
  if (args.includes("--check-local")) {
    const cfg = loadLocalConfig();
    console.log(`jstack.local.json OK (model ${cfg.localAide.model}, hosts ${Object.keys(cfg.hosts).join(", ")})`);
    return;
  }
  console.error("Usage: node scripts/install.mjs --check-local");
  process.exitCode = 2;
}

try {
  main();
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
