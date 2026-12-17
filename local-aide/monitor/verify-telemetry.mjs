import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = "C:\\Users\\Jaydon\\local-aide";
const telPath = join(root, "state", "telemetry.jsonl");
const marker = `TELEM-TEST-${Date.now()}`;

const out = execFileSync(
  "powershell.exe",
  ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(root, "local-aide.ps1"), "-Prompt", `Reply with ONLY: ${marker}`],
  { encoding: "utf8", timeout: 120000 }
).trim();

if (!out.includes(marker)) {
  console.error("Unexpected reply:", out);
  process.exit(1);
}
if (!existsSync(telPath)) {
  console.error("telemetry.jsonl missing");
  process.exit(1);
}
const lines = readFileSync(telPath, "utf8").trim().split(/\r?\n/);
const last = JSON.parse(lines[lines.length - 1]);
if (!(last.tokensPerSec > 0) || !(last.promptTokens > 0) || !(last.completionTokens > 0) || !last.summary) {
  console.error("Invalid telemetry record:", last);
  process.exit(1);
}
console.log(`Recorded tok/s=${last.tokensPerSec}, promptTokens=${last.promptTokens}, completionTokens=${last.completionTokens}`);
console.log("TELEMETRY_VERIFIED_OK");
