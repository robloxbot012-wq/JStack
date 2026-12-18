# JStack — Unified Local-First AI Stack

> **Plain English (`/bro`):** Everything in your AI setup lives right here in **one clean repo**, split into **4 clear folders**:
> 1. **`server-mode/`** — Keeps your Windows Server PC fast, lean, and awake 24/7 (auto-closes bloat apps on startup, frees RAM, disables sleep/PCIe power-saving, opens LAN ports).
> 2. **`local-aide/`** — Runs your 5-bot local `qwen4` AI engine on ServerPC, connects it to Cursor & Antigravity to save cloud tokens, displays the live 5-slot Windows Dashboard, and runs overnight LoRA training.
> 3. **`skills/`, `rules/`, `agents/`, `prompt-translator/`** — All **66** AI skills (`/bro`, `/newproject`, `/grill-me`, `/poteto-mode`, `/arena`, etc.), rules, agents, and Prompt Translator v2 for Cursor & Antigravity.
> 4. **`graphify/`** — Builds an instant AST map of any codebase so AI reads way fewer files.

---

## Architecture Overview

```text
JStack/
├── server-mode/          # Block 1: Windows Server Mode Toolkit (RAM, power, firewall, health)
├── local-aide/           # Block 2: 5-slot C++ llama-server + router, MCP, hooks, 5-slot WPF Monitor, LoRA trainer
│   ├── engine/           #   llama-router.mjs, switch-engine.mjs, engine-config.json, serverpc-ram-cleanup.ps1
│   ├── scripts/          #   local-aide-mcp.mjs, local-agent-runner.mjs, hooks, cloud-gateway.mjs, doctor.mjs
│   ├── monitor/          #   Native Windows WPF 5-slot Dashboard (LocalAideMonitor)
│   └── training-staging/ #   Nightly quiet-hours Qwen4 LoRA training & eval pipeline
├── skills/               # Block 3: 66 unified skills for Cursor & Antigravity
├── rules/                #   Always-on rules (dual-output-bro, local-aide 5-slot, prompt-translator)
├── agents/               #   Subagent definitions (local-worker 1..5, poteto-agent, comment-sicko)
├── prompt-translator/    #   Native Prompt Translator v2 (src/, eval/, test/)
├── hooks/ & .mcp.json    #   Plugin manifests & hook templates (.cursor-plugin/, plugin.json)
└── graphify/             # Block 4: Deterministic AST codebase knowledge graph
```

---

## Quick Start by Block

### 1. Prepare a Windows Server PC (`server-mode/`)
```powershell
cd server-mode
.\setup-server-mode.ps1
```
- Disables desktop startup bloat with a reversible JSON backup (`scripts/restore-startup.ps1`), frees RAM via logon task `ServerModeRamGuard`, disables AC sleep/PCIe throttling, opens LAN ports (`11434`, `11435`), and runs `scripts/server-health.ps1`.

### 2. Run & Verify Local-Aide (`local-aide/`)
```powershell
cd local-aide

# Start / switch ServerPC to 5-slot native C++ llama-server (or rollback with --engine ollama)
node engine/switch-engine.mjs --engine llama-server

# Full health, endpoint, hook & mirror diagnostics
node scripts/doctor.mjs

# Run all 7 offline Node unit suites + 66 .NET Monitor tests
node scripts/run-all-verify.mjs --unit
dotnet test monitor/Tests/LocalAideMonitor.Tests.csproj --nologo
```

### 3. Install Skills, Rules & Prompt Translator (Root Plugin)
- **Cursor / Antigravity:** Import this repository (`https://github.com/robloxbot012-wq/JStack`) or run:
  ```bash
  node scripts/install.mjs
  ```
- **Prompt Translator Tests:**
  ```bash
  cd prompt-translator
  npm test
  ```

### 4. Codebase Knowledge Graph (`graphify/`)
```bash
python -m graphify update .
```

---

## License
MIT
