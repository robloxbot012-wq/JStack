# local-aide-server

**Windows Server Mode Toolkit: Turn any Windows 10/11 PC into a lean, always-on AI & home server.**

> **Part of the 4-Repo AI Stack:**
> 1. **[local-aide-server](https://github.com/robloxbot012-wq/local-aide-server)** *(this repo)* — Windows Server PC optimization (RAM cleanup, zero-sleep/PCIe power tuning, LAN firewall, health diagnostics)
> 2. **[local-aide](https://github.com/robloxbot012-wq/local-aide)** — 5-slot native C++ `llama-server` engine, MCP server, token-saving hooks, 5-slot WPF Monitor & nightly LoRA trainer
> 3. **[JStack-Skills](https://github.com/robloxbot012-wq/JStack-Skills)** — Unified skills, rules, agents, `/bro`, `/newproject`, `/grill-me` & Prompt Translator for Cursor & Antigravity
> 4. **[graphify](https://github.com/robloxbot012-wq/graphify)** — Deterministic AST codebase knowledge graph

This toolkit provides a comprehensive set of PowerShell scripts to optimize your Windows machine for running AI models, home automation servers, and other always-on services. It focuses on reducing system bloat, preventing sleep states, and ensuring optimal performance for 24/7 operation.

## What it does

- **Startup Bloat Disabler & RAM Optimizer**: Automatically identifies and disables unnecessary startup applications and services that consume RAM and CPU cycles.
- **Zero-Sleep & PCIe Power Tuning**: Configures power settings to prevent the system from sleeping or hibernating, ensuring your server is always available.
- **LAN Firewall Helper**: Simplifies the process of configuring Windows Firewall rules for common AI and server ports.
- **Health Diagnostics**: Provides a comprehensive health check of your system's readiness for server mode.
- **100% Reversible Startup Backup**: All changes to startup applications are backed up and can be easily restored.

## Quick Start

1.  **Clone the repository:**
    ```bash
    git clone https://github.com/robloxbot012-wq/local-aide-server.git
    cd local-aide-server
    ```

2.  **Run the setup script:**
    ```powershell
    .\setup-server-mode.ps1
    ```
    This single command will perform all the necessary optimizations. You can run it with elevated privileges (as Administrator) to also configure firewall rules.

## Individual Script Usage

While the main setup script handles everything, you can also run individual scripts for more control.

| Script | Description | Example Usage |
|---|---|---|
| `.\scripts\ram-optimizer.ps1` | Disables startup bloat and closes running bloat processes. | `.\scripts\ram-optimizer.ps1 -DisableStartupBloat -CloseRunningBloat` |
| `.\scripts\server-power-tune.ps1` | Applies power settings for zero-sleep and PCIe performance. | `.\scripts\server-power-tune.ps1 -Apply` |
| `.\scripts\configure-firewall.ps1` | Configures firewall rules for specified ports. | `.\scripts\configure-firewall.ps1 -Ports 11434,11435` |
| `.\scripts\server-health.ps1` | Runs a health check on the system. | `.\scripts\server-health.ps1` |
| `.\scripts\restore-startup.ps1` | Restores startup applications from the backup. | `.\scripts\restore-startup.ps1` |

## Safety Guarantees

- **Never kills active terminal jobs**: The RAM optimizer is designed to be safe and will not terminate any active processes in your terminal.
- **Backs up every removed Run entry to JSON**: All changes to startup applications are backed up to a JSON file, allowing for easy restoration.
- **Zero third-party dependencies**: All scripts are written in pure PowerShell and do not require any external dependencies.

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.