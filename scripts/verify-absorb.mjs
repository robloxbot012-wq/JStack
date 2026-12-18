#!/usr/bin/env node
// Verifies files absorbed into JStack (U0) still equal their newest source copies.
// Comparison is CRLF-insensitive: sha256 over content with \r\n normalized to \n.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const home = process.env.USERPROFILE || process.env.HOME;

const ABSORBED = [
  [join(home, "local-aide/training-staging/continuous_trainer.py"), "local-aide/training-staging/continuous_trainer.py"],
  [join(home, "local-aide/training-staging/eval_and_promote.py"), "local-aide/training-staging/eval_and_promote.py"],
  [join(home, "local-aide/training-staging/run-training.ps1"), "local-aide/training-staging/run-training.ps1"],
  [join(home, "local-aide/training-staging/tests/test_eval_metrics.py"), "local-aide/training-staging/tests/test_eval_metrics.py"],
  [join(home, ".gemini/config/plugins/pstack/rules/no-false-data.md"), "rules/no-false-data.md"],
  [join(home, ".gemini/config/plugins/auto-graphify/rules/AGENTS.md"), "rules/auto-graphify.md"],
  [join(home, "Ai tesithng/GATES.md"), "prompt-translator/GATES.md"],
];

const digest = (path) =>
  createHash("sha256").update(readFileSync(path, "utf8").replace(/\r\n/g, "\n")).digest("hex");

let bad = 0;
for (const [src, rel] of ABSORBED) {
  const a = digest(src);
  const b = digest(join(repo, rel));
  const ok = a === b;
  if (!ok) bad += 1;
  console.log(`${ok ? "OK  " : "DIFF"} ${a.slice(0, 12)} ${b.slice(0, 12)} ${rel}`);
}
console.log(`${ABSORBED.length - bad}/${ABSORBED.length} absorbed files match their source`);
process.exitCode = bad ? 1 : 0;
