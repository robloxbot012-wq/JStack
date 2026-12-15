import { existsSync } from "node:fs";

const required = [
  "N:\\Local aides\\local-aide.ps1",
  "N:\\Local aides\\scripts\\local-aide-mcp.mjs",
  "N:\\Local aides\\scripts\\guard-swarm-hook.mjs",
  "N:\\Local aides\\monitor\\dist\\LocalAideMonitor.exe",
  "N:\\Local aides\\monitor\\register-startup.ps1",
  "N:\\Local aides\\install-from-nas.ps1",
];
for (const p of required) {
  if (!existsSync(p)) {
    console.error("Missing mirrored file:", p);
    process.exit(1);
  }
}
console.log("MIRROR_VERIFIED_OK");
