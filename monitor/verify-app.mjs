import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

const exe = "C:\\Users\\Jaydon\\local-aide\\monitor\\dist\\LocalAideMonitor.exe";
if (!existsSync(exe)) {
  console.error("Missing exe:", exe);
  process.exit(1);
}

// 1. Self-test HTTP /stats endpoint
execFileSync(exe, ["--self-test"], { timeout: 15000 });

// 2. Verify Windows Startup registry key
const regOut = execFileSync(
  "powershell.exe",
  ["-NoProfile", "-Command", "(Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'LocalAideMonitor').LocalAideMonitor"],
  { encoding: "utf8" }
).trim();

if (!regOut.includes("LocalAideMonitor.exe") || !regOut.includes("--minimized")) {
  console.error("Startup registry key invalid:", regOut);
  process.exit(1);
}
console.log("Startup key:", regOut);
console.log("MONITOR_APP_VERIFIED_OK");
