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


## Testing rules (keep the monitor and circuit breaker clean)

- Run `node scripts/run-all-verify.mjs` (or `--unit` without ServerPC) after any change under `scripts/`.
- Any `verify-*.mjs` that imports `local-aide-client.mjs` / `local-macros.mjs` must set `process.env.LOCAL_AIDE_TEST = "1"`
  (no production telemetry/usage.log/circuit-breaker writes) and usually `LOCAL_AIDE_OFFLINE = "1"` (no LLM calls),
  or carry a `// local-aide-test: live-ok` marker. `verify-test-isolation.mjs` enforces this.
- Callers with a deterministic fallback pass `bestEffort: true` to `runLocalAide` so misses never trip the breaker.
- Timeouts from budgets under 15s never count against the circuit breaker (they can't tell slow from dead).
- Never `process.exit()` past cleanup in tests; register `process.on("exit", ...)` for state files.
