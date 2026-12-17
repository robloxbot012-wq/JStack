# Main PC on the LAN (`DESKTOP-UG77E1I`)

- **Profile:** `C:\Users\Jaydon`
- **Canonical Repo:** `C:\Users\Jaydon\local-aide`
- **NAS Mirror:** `N:\Local aides` (published via `node scripts/sync-to-nas.mjs --prune`)

## Routing & Runtime
- `scripts/runtime-config.mjs` probes `127.0.0.1`, `192.168.137.1`, and `192.168.1.29` in parallel (preferring gigabit LAN `192.168.137.1:11434` for ServerPC Ollama and `:11435` for LocalAideMonitor), falling back to remote HTTPS (`config.json` / `LOCAL_AIDE_URL`) or offline zero-LLM tools.
- Cursor (`~/.cursor`) and Antigravity (`~/.gemini/config/plugins/migrated-settings`) invoke `scripts/local-aide-mcp.mjs` (3 consolidated meta-tools: `local_analyze`, `local_execute`, `local_agent`) and the 5 guard/compression hooks directly from `C:\Users\Jaydon\local-aide\scripts\`.
- PowerShell callers (`busy-work.ps1`, scripts) may invoke `C:\Users\Jaydon\local-aide\local-aide.ps1` directly (which shares quiet-hours, LoRA training lockout, `config.json`, and `circuit-breaker.json` checks).

## Lockouts & Diagnostics
- Quiet hours: `00:30–06:00 Asia/Shanghai`.
- LoRA training lockout: checked via local ServerPC state or LAN Monitor `/stats`.
- Diagnostics: `node scripts/doctor.mjs` or `.\local-aide.ps1 -Doctor`.
