import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const contractDir = join(process.cwd(), "test", "contract");
const files = readdirSync(contractDir)
  .filter((f) => f.endsWith(".test.mjs"))
  .map((f) => join("test", "contract", f));

if (files.length === 0) {
  console.error("No contract test files found.");
  process.exit(1);
}

const res = spawnSync(process.execPath, ["--test", ...files], {
  stdio: "inherit",
});

if (res.status !== 0) {
  process.exit(res.status ?? 1);
}

console.log("CONTRACT_GATES_PASSED");
