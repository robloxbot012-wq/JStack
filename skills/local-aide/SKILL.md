---
name: local-aide
description: Full reference manual for local-aide MCP tools, /swarm Stage 1-2 routing, cache-shield limits, and troubleshooting
---

# Local-Aide Full Reference Manual

## 1. Core MCP Tools

### `local_analyze`
- **Purpose**: Inspect repo structure, read large files, search code, and analyze diffs.
- **Modes**:
  - `mode="repomap"`: Instant directory tree (0 LLM tokens).
  - `mode="read_smart"`: Smart file reading (`<=150L`/skeleton/query filtering).
  - `mode="skeleton"`: Structural outline of files.
  - `mode="search"`: Workspace-wide grep with short-circuiting.
  - `mode="investigate"`: Automatically consumes `graphify-out/graph.json` for architecture/symbol lookups.
  - `mode="diff"` / `mode="code_review"` / `mode="compact"`: Analyze git diffs, review code, or compact large text.

### `local_execute`
- **Purpose**: Run commands, write/edit files, and perform git operations locally.
- **Modes**:
  - `mode="run_triage"`: Execute shell commands with log triage.
  - `mode="write_file"`: Author new files (boilerplate, tests, scripts).
  - `mode="edit_file"` / `mode="apply_patch"`: Apply surgical or batched edits with optional syntax check.
  - `mode="test_fix_loop"`: Run test/fix loop locally.
  - `mode="git"`: Stage, commit, push, or check status.

### `local_agent`
- **Purpose**: Spawn and manage local `qwen4` sub-agents for parallel work.
- **Actions**:
  - `start`: Launch agents with specific tasks and ownership.
  - `status`: Check progress of running agents.
  - `wait`: Block until agents finish or slots free up.

## 2. `/swarm` & `/orchestrate` Routing (Stage 1-2)

### Stage 1: Mandatory Local First
- **Rule**: The first 5 sub-agents **MUST** be local `qwen4` agents via `local_agent(action="start", ...)` (backed by ServerPC's 5-slot native C++ `llama-server` + `llama-router`).
- **Task Selection**: Assign **long, tedious, easy, high-token-volume** tasks (CRUD, boilerplate, bulk renames, docs, unit tests).
- **Constraint**: Never waste local slots on quick 5-second chores. Cloud workers are blocked until Stage 1 is active.

### Stage 2: Dynamic Complexity Routing
- **Long/Tedious/Easy**: **ALWAYS** keep on local `qwen4`. Refill free slots as they open.
- **Complex/High-Judgment**: Route to cloud workers (Architecture, deep debugging, security audits, race conditions).
- **Cloud Constraints**: Cloud workers must not touch files owned by local agents and should use `local_analyze` for context.

## 3. Environment & Cache-Shield Limits

### Environments
- **ServerPC (Windows Local)**: Auto-detects `127.0.0.1:11434` (`llama-router.mjs` -> native C++ `llama-server.exe` on `127.0.0.1:11436`, 5 unified-KV slots).
- **Non-ServerPC (LAN / Remote)**: Uses local SHA256 cache first, then direct LAN host (`192.168.137.1` / `192.168.1.29`) or authenticated HTTPS Cloudflare tunnel (`LOCAL_AIDE_URL` + `LOCAL_AIDE_TOKEN`).
- **Cursor Cloud Mode / Standalone Ubuntu**: `local-aide` MCP is intentionally omitted from `JStack-Skills`; when `local_*` tools are absent, fall back directly to native Cursor tools and `Task` subagents.

### Cache-Shield & Anti-Hang
- **Hard Caps**: 60s (single), 90s (multi-file).
- **Watchdogs**: 12s slot wait, 25s first-token, 15s mid-stream stall.
- **Circuit Breaker**: Opens for 120s after 2 consecutive failures. Hooks fail open to cloud.

### Lockouts (Training & Quiet Hours)
- **Training Active**: If LoRA is `running` or `evaluating`, local models are **disabled**.
- **Quiet Hours**: `00:30-06:00 Asia/Shanghai`. Local models are **disabled**.
- **Behavior**: During lockouts, all calls automatically route to cloud. Do not attempt to force local execution.

## 4. Troubleshooting
- **Stalls**: If `local_analyze` hangs, check `C:\Users\Jaydon\local-aide\state\usage.log`.
- **Graph Stale**: Run `graphify-auto-update.ps1 -Mode update-if-stale` after major edits.
- **Opt-out**: Use `/local-aide` to disable local-aide for the current session.