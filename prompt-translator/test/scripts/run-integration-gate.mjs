import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const intDir = join(process.cwd(), "test", "integration");
const files = readdirSync(intDir)
  .filter((f) => f.endsWith(".test.mjs"))
  .map((f) => join("test", "integration", f));

if (files.length === 0) {
  console.error("No integration test files found.");
  process.exit(1);
}

const res = spawnSync(process.execPath, ["--test", ...files], {
  stdio: "inherit",
});

if (res.status !== 0) {
  process.exit(res.status ?? 1);
}

console.log("INTEGRATION_GATES_PASSED");
