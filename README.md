# local-aide

Local-first AI assistant and MCP server (`scripts/local-aide-mcp.mjs`) routing heavy code reading, search, git diffs, summaries, and subagent tasks to ServerPC's local `qwen4-35b-a3b:iq4xs` over direct gigabit LAN, an authenticated HTTPS Cloudflare tunnel, or offline zero-LLM AST/search tools.

## Endpoint Resolution Order

`scripts/runtime-config.mjs` (`resolveOllamaEndpoint`) selects the fastest available backend automatically:

1. **Local / LAN (`http://127.0.0.1:11434`, `192.168.137.1`, `192.168.1.29`)** — direct TCP probe on port `11434` (plus LocalAideMonitor on `11435`).
2. **Remote HTTPS (`LOCAL_AIDE_URL` + `LOCAL_AIDE_TOKEN`)** — Bearer-authenticated HTTPS gateway when off-LAN or `LOCAL_AIDE_FORCE_REMOTE=1`.
3. **Offline Zero-LLM Fallback** — if neither LAN nor remote gateway is reachable, `local_skeleton`, `local_repomap`, `local_search`, and `local_diff` still run locally with zero LLM calls, while IDE hooks fail open so native edits/commands/reads continue uninterrupted.

## Cursor Cloud Mode & Linux/macOS Setup

`install.sh` installs `local-aide` into `~/.local-aide` (pure Node.js >= 18, zero PowerShell, zero Tailscale/VPN) and configures `~/.cursor/mcp.json` and `~/.cursor/hooks.json`:

```bash
git clone --depth 1 https://github.com/robloxbot012-wq/local-aide.git ~/.local-aide-src
bash ~/.local-aide-src/install.sh
```

For Cursor Background/Cloud Agents, `.cursor/environment.example.json` provides a ready-to-copy container setup. Set `LOCAL_AIDE_URL` and `LOCAL_AIDE_TOKEN` in Cursor Cloud Secrets (or pass them when running `install.sh` to write `~/.local-aide/config.json` with `0600` permissions). When unset or unreachable, Cursor Cloud Mode automatically runs offline with zero-LLM tools.

## ServerPC Bearer-Authenticated HTTPS Cloud Gateway

Expose ServerPC `qwen4` over HTTPS without Tailscale or VPN using:

- `scripts/cloud-gateway.mjs`: HTTP reverse proxy on `127.0.0.1:11437` (override with `LOCAL_AIDE_GATEWAY_PORT`) enforcing timing-safe `Authorization: Bearer <token>` from `state/gateway-token.txt` (auto-generated 64-hex token with `0600` mode).
  - Unauthenticated `GET /health` -> `200 {"ok":true}`
  - Missing/invalid token -> `401`
  - Allowlisted Ollama routes (`POST /api/chat`, `GET /api/tags`, `GET /api/ps`) and Monitor routes (`GET /stats`, `POST /ingest/*`) -> proxied to local services
  - All other routes (e.g. `POST /train/start`) -> `403 {"error":"endpoint not allowed"}`
- `scripts/start-cloud-tunnel.ps1`: Starts `cloud-gateway.mjs` on port `11437` and launches `cloudflared` (`--url http://127.0.0.1:11437`, or named tunnel via `-TunnelName`), saving the live `https://*.trycloudflare.com` URL to `state/tunnel-url.txt` and printing `LOCAL_AIDE_URL` / `LOCAL_AIDE_TOKEN`.
- `scripts/register-cloud-tunnel.ps1`: Registers an idempotent Windows logon Scheduled Task (`LocalAideCloudGateway`) on ServerPC:

```powershell
.\scripts\register-cloud-tunnel.ps1 -StartNow
# Optional named tunnel:
.\scripts\register-cloud-tunnel.ps1 -TunnelName "my-tunnel" -StartNow
# Remove task:
.\scripts\register-cloud-tunnel.ps1 -Unregister
```

## Swarm Routing, 4 Local Slots & Auto-Compaction

- **4 Concurrent Local `qwen4` Slots**: `local_agent_start` runs up to 4 concurrent tool-calling local agents (`local-1..4`, 60 steps / 30 min each). `local_agent_wait` defaults to `waitMode: "any"` when waiting on multiple jobs and immediately alerts the cloud orchestrator with `freeSlots`, `newlyCompleted`, and `slotAvailableNotice` as soon as a slot frees up.
- **Stage 2 Dynamic Routing + `Hydrogen (Medium)` Floor**: Stage 1 requires the first 4 sub-agents to be local `qwen4` workers on long, tedious, easy tasks. In Stage 2, `guard-swarm-hook.mjs` continues routing tedious/easy tasks back to local `qwen4` while allowing complex architecture/debugging tasks on cloud workers clamped to `cloudModelFloor: "Gemini 4 Hydrogen (Medium)"` in `swarm-config.json` (never downgrading to `Hydrogen (Low)`).
- **Auto-Compaction (>8 KB) & Verbose Shell Guard**: `local-aide-client.mjs` automatically compacts replies larger than 8 KB via `qwen4` and archives the verbatim text to `state/outputs/<jobId>.txt` (pruned to 100 files / 50 MB). `guard-command-hook.mjs` routes verbose build/test/install/log/patch/dump commands (`npm install`, `pip install`, `docker logs`, `kubectl logs`, `git log -p`, `git show`, unbounded `Get-Content`/`cat`) to `local_run_triage`.
- **Normalized SHA256 Cache (7-Day TTL, 250 MB LRU)**: `local-aide-client.mjs` normalizes CRLF, trailing spaces, excess blank lines, and ISO-8601 timestamps before hashing (with full `files[]` contents included so file edits always invalidate stale entries), refreshes `mtime` on hits, expires entries older than 7 days, and evicts oldest entries above 250 MB.

## Mandatory `local_git` / `scripts/local-git.mjs`

Use the `local_git` MCP tool or `scripts/local-git.mjs` for git commits and pushes so commit subjects are drafted from staged diffs by `qwen4` and hook freshness timestamps (`state/last-call.txt`, `state/last-llm-call.txt`) stay updated:

```bash
node scripts/local-git.mjs --repo "/path/to/repo" --action commit_and_push
```

Supported `--action` values: `status`, `commit`, `push`, `commit_and_push` (plus optional `--message`, `--file`, `--remote`, `--branch`).

## Training & Quiet-Hours Lockout

`scripts/training-guard.mjs` automatically pauses local LLM inference during:

- **Quiet hours**: `00:30–06:00` `Asia/Shanghai` (`UTC+8`)
- **Active ServerPC LoRA training**: when `A:\qwen4-lora\state\training-status.json` (or Monitor `/stats`) reports `state` as `running` or `evaluating`

During lockout, `POST /api/chat` on the gateway returns `503`, MCP inference and `local-git.mjs` refuse with the lockout reason, and IDE `guard-*` hooks automatically allow native tools directly (`decision: "allow"` / `permission: "allow"`).

## Verification

Run the cross-mode suite (LAN inference, Cloud Gateway auth/403/proxy, Cursor Cloud offline mode, Plan/Ask `readOnlyHint` annotations, Training/Quiet-Hours lockout, and `guard-write-hook.mjs` freshness/exemption checks):

```bash
node scripts/verify-all-modes.mjs
```
