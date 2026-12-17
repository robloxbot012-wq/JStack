# Laptop Device Mode (`LAPTOP-6SDV1AOO`)

Design for `LAPTOP-6SDV1AOO` (and any off-LAN Windows/Linux/macOS client).

## Endpoint Resolution (Zero VPN / Zero Tailscale)
1. **On Home LAN:** `scripts/runtime-config.mjs` automatically connects over direct LAN (`192.168.137.1` / `192.168.1.29`) to ServerPC Ollama (`11434`) and LocalAideMonitor (`11435`).
2. **Off-LAN (Remote HTTPS):** Falls back automatically to `config.json` (`remoteUrl` + `remoteToken`) or `LOCAL_AIDE_URL` + `LOCAL_AIDE_TOKEN` pointing at ServerPC's Bearer-authenticated `cloud-gateway.mjs` behind Cloudflare Tunnel (including `GET /train/loss-history` sync in `StatsPoller.cs`).
3. **Offline:** Zero-LLM tools (`skeleton`, `repomap`, `search`, `diff`) continue locally, and all IDE guard/compression hooks fail open cleanly.

## Setup & Sync
- Windows: run `N:\Local aides\install-from-nas.ps1` when on LAN, then place `remoteUrl` and `remoteToken` in `%USERPROFILE%\local-aide\config.json` (see `config.example.json`; gitignored).
- Linux/macOS/Cursor Cloud: run `LOCAL_AIDE_URL=... LOCAL_AIDE_TOKEN=... bash ./install.sh`.
- Verify health anytime: `node scripts/doctor.mjs` (or `--offline`).
