# local-aide

**Slash cloud LLM token usage in Cursor and Antigravity** by automatically offloading file analysis, repo mapping, symbol outlines, codebase search, git diffs, build/test triage, context compaction, and 3-way parallel local swarms to your local **Ollama** GPU — backed by deterministic `PreToolUse`/`PostToolUse` enforcement hooks and a native Windows WPF real-time telemetry monitor.

---

## Features

- **8 Zero-Cloud-Token MCP Tools** (`scripts/local-aide-mcp.mjs`):
  - `local_repomap` — Instant zero-LLM directory symbol map (BFS, skips `node_modules`/`.git`/`dist`).
  - `local_skeleton` — Instant zero-LLM file outline with exact line numbers (3×–10× smaller than full reads).
  - `local_aide` — Offload bulk file reading (`files[]`), code drafting, unit tests, refactoring diffs, summaries, and status text to Ollama.
  - `local_search` — Run `rg` / `Select-String` locally and return a compact summary.
  - `local_diff` — Review/summarize `git diff` locally.
  - `local_run_triage` — Run a build/test command locally and triage verbose errors.
  - `local_compact` — Compress long logs or `/swarm` handoffs to ≤200 tokens.
  - `local_swarm` — Run up to **3 concurrent local Ollama workers** in parallel (0 cloud worker tokens).
- **Hard Lifecycle Hook Enforcement** (Cursor & Antigravity):
  - **Read Guard**: Blocks full-file reads over `150` lines (allowing narrow `<=120`-line surgical reads for edits) and redirects to `local_skeleton` / `local_aide`.
  - **Write Guard**: Per-conversation gate ensuring `local_aide` is used before writing/editing (fails open automatically if Ollama is offline or during optional quiet hours).
  - **Swarm Guard**: Enforces running `local_swarm` (3 local workers) before spawning cloud swarm/subagent workers.
  - **Instant Opt-Out**: Invoke `/local-aide` in any chat to bypass local routing for that session.
- **Native Windows WPF Real-Time Monitor (`LocalAideMonitor`)**:
  - Starts minimized to the Windows System Tray on boot (`--minimized`) with an optional draggable **Compact Mini-Bar**.
  - High-fidelity 1-second real-time **Tokens/sec** and **GPU & VRAM %** charts (2-minute rolling window, smooth Bezier curves).
  - Live 3-slot active tasks panel, plain-English completed task summaries, cloud tokens saved, and cache hit rate.
  - Works on a **single PC** (`127.0.0.1`) or **2-PC LAN** setup (client PC streams live stats from your GPU host on port `11435`).

---

## Quick Start (Windows)

### Prerequisites
- [Ollama](https://ollama.com/) running locally or on a LAN GPU PC with at least one chat/code model pulled (e.g. `ollama pull qwen2.5-coder:14b`).
- [Node.js](https://nodejs.org/) v18+ on `PATH`.
- *(Optional, for the native WPF Monitor app)* [.NET 6+ SDK](https://dotnet.microsoft.com/download).

### One-Command Install

```powershell
git clone https://github.com/robloxbot012-wq/local-aide.git
cd local-aide
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

The interactive installer will:
1. Ask for your Ollama host (`127.0.0.1` for single-PC, or your GPU server's LAN IP for 2-PC) and let you pick from your installed Ollama models.
2. Write `%USERPROFILE%\local-aide\config.json` and install all scripts.
3. Auto-configure **Cursor** (`~/.cursor`) and **Antigravity** (`~/.gemini/config/plugins/migrated-settings`) with MCP tools, `hooks.json`, always-on rules, `local-worker` subagent, and the `/local-aide` opt-out skill.
4. Build `LocalAideMonitor.exe`, register Windows startup (`HKCU:\...\Run\LocalAideMonitor`), create a Start Menu shortcut, and launch it in the System Tray.

Restart **Cursor** / **Antigravity** after installation to load the new MCP tools and hooks.

### Headless / Scripted Install

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 `
  -NonInteractive -OllamaHost "192.168.1.50" -Model "qwen2.5-coder:14b"
```

---

## Configuration (`%USERPROFILE%\local-aide\config.json`)

See [`config.example.json`](config.example.json):

```json
{
  "ollamaHosts": ["127.0.0.1"],
  "ollamaPort": 11434,
  "telemetryPort": 11435,
  "model": "qwen2.5-coder:14b",
  "maxSlots": 3,
  "readGuardMaxLines": 150,
  "readGuardRangeMaxLines": 120,
  "quietHours": {
    "enabled": false,
    "start": "00:30",
    "end": "06:00",
    "utcOffsetHours": 0
  }
}
```

- **2-PC LAN Setup**: Run `.\install.ps1` on your GPU Server PC (host `127.0.0.1`; allow inbound TCP `11434` & `11435` on your private LAN firewall) and on your daily workstation (host `<ServerPC-LAN-IP>`). Both PCs will share live ServerPC stats and GPU graphs automatically.
- **Disable for a session**: Type `/local-aide` in Cursor or Antigravity to opt out and run purely on the cloud model.
- **View CLI stats**: Run `powershell -File "$env:USERPROFILE\local-aide\stats.ps1"`.

## Uninstall

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1
```

## License

MIT — see [`LICENSE`](LICENSE).
