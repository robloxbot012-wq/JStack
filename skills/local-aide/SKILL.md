---
name: local-aide
description: Full reference manual for local-aide MCP tools, /swarm Stage 1-2 routing, cache-shield limits, and troubleshooting
---

# Local-Aide Full Reference Manual

Desktop local-aide talks to a local qwen4 model through MCP. This Cursor cloud / Grok VM has no `local_analyze`, `local_execute`, or `local_agent` tool, cannot open `192.168.137.1`, and has no `C:\Users\Jaydon\...` tree. Keep the same routing policy. Use the tools this VM actually has.

## 1. Core tools

### `local_analyze` (desktop MCP)

- **Purpose**: Inspect repo structure, read large files, search code, and analyze diffs.
- **Modes**:
  - `mode="repomap"`: Instant directory tree (0 LLM tokens).
  - `mode="read"`: Smart file reading with optional query filtering.
  - `mode="search"`: Workspace-wide grep with short-circuiting.
  - `mode="investigate"`: Architecture and symbol lookups from the shared graph.
  - `mode="diff"`: Analyze git diffs.

When `local_analyze` is not connected, use Glob for `repomap`, Read for `read`, Grep for `search`, and `git diff` for `diff`. For `investigate`, call Graphify MCP (`graphify_find`, `graphify_callers`, `graphify_node`, `graphify_file_neighbors`, `query_graph`) when that namespace is connected. Otherwise Read and Grep the paths you already have.

### `local_execute` (desktop MCP)

- **Purpose**: Run commands, write/edit files, and perform git operations locally.
- **Actions**:
  - `run`: Execute shell commands with log triage.
  - `write`: Author new files (boilerplate, tests, scripts).
  - `edit`: Apply surgical or multi-line edits atomically.
  - `git`: Commit, push, or manage branches.

When `local_execute` is not connected, use Shell for `run` and `git`, Write for `write`, and StrReplace for `edit`.

### `local_agent` (desktop MCP)

- **Purpose**: Spawn and manage local `qwen4` sub-agents for parallel work.
- **Actions**:
  - `start`: Launch agents with specific tasks and ownership.
  - `status`: Check progress of running agents.
  - `wait`: Block until agents finish or slots free up.

When `local_agent` is not connected, do not call `local_agent_start`. Parallel code work uses `Task` with `subagent_type: "generalPurpose"`. Text chores stay in the parent model. This VM has no `plugin/cloud-call.mjs` and Task has no local-aide worker type.

## 2. `/swarm` & `/orchestrate` Routing (Stage 1-2)

### Stage 1: Local first, when the local tools exist

- **Rule**: If `local_agent` is connected, the first 4 sub-agents **MUST** be local `qwen4` agents via `local_agent` start.
- **Task Selection**: Assign **long, tedious, easy, high-token-volume** tasks (CRUD, boilerplate, bulk renames, docs, unit tests).
- **Constraint**: Never waste local slots on quick 5-second chores. Cloud workers wait until Stage 1 is active.
- **This VM**: `local_agent` is not connected. Skip the four local slots, say so, and do not block cloud work waiting for a LAN aide.

### Stage 2: Dynamic Complexity Routing

- **Long/Tedious/Easy**: When a local slot is free, keep it on local `qwen4`.
- **Complex/High-Judgment**: Route to cloud workers (Architecture, deep debugging, security audits, race conditions).
- **Cloud Constraints**: Cloud workers must not touch files owned by a live local agent. When no local agent is running, that constraint is idle.
- **This VM**: Tedious and complex work both run in the parent or on `Task` workers.

## 3. Environment & Cache-Shield Limits

### Environments

- **ServerPC**: Auto-detects `127.0.0.1:11434`.
- **Non-ServerPC (LAN)**: Uses the local SHA256 cache, then `192.168.137.1:11434`.
- **This VM**: Neither of those endpoints is reachable. Do not call them. Do not read `C:\Users\Jaydon\local-aide\`.

### Cache-Shield & Anti-Hang

Desktop caps still apply when the MCP tools are connected: 60s (single), 90s (multi-file); watchdogs 12s slot wait, 25s first-token, 15s mid-stream stall; circuit breaker opens for 120s after 2 consecutive failures. Hooks fail open to cloud. This VM has no local-aide hooks.

### Lockouts (Training & Quiet Hours)

- **Training Active**: If LoRA is `running` or `evaluating`, local models are **disabled**.
- **Quiet Hours**: `00:30-06:00 Asia/Shanghai`. Local models are **disabled**.
- **Behavior**: During lockouts, all calls route to cloud. Do not attempt to force local execution. An unreachable aide uses that same cloud path.

## 4. Troubleshooting

- **Stalls**: A missing `local_analyze` tool is not a hung desktop process. Do not read `C:\Users\Jaydon\local-aide\state\usage.log` from this VM.
- **Graph Stale**: Do not run `graphify-auto-update.ps1`. Use Graphify MCP `setup_status` and `graph_stats`.
- **Opt-out**: Use `/local-aide` to disable local-aide routing for the current session.
