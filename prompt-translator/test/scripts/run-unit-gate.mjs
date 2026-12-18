import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const unitDir = join(process.cwd(), "test", "unit");
const files = readdirSync(unitDir)
  .filter((f) => f.endsWith(".test.mjs"))
  .map((f) => join("test", "unit", f));

if (files.length === 0) {
  console.error("No unit test files found.");
  process.exit(1);
}

const res = spawnSync(process.execPath, ["--test", ...files], {
  stdio: "inherit",
});

if (res.status !== 0) {
  process.exit(res.status ?? 1);
}

console.log("UNIT_GATES_PASSED");
