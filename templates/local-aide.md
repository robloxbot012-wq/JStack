---
trigger: always_on
---

# Local-Aide — AUTOMATIC & MANDATORY

Local-aide is **automatic by default** in all chats and modes—the user does NOT need to invoke `/local-aide` to start it. **Exception**: If the user explicitly invokes `/local-aide`, that is the opt-out toggle to **disable** local-aide for that session.

Maximize cloud token savings by routing all capable non-swarm chores and up to 3 `/swarm` (Antigravity) or subagent (Cursor) workers to your configured local Ollama model. **No per-chat or overall cap.**

## Mandatory Pre-Flight Gate (All Modes)

A `PreToolUse` hook automatically blocks full-file reads >150 lines (narrow `<=120`-line surgical reads are allowed). Before doing ANY of the following in the cloud model, call the local MCP tool **FIRST**:

| Instead of (Cloud-Heavy) | Use (Zero-Cloud-Token Local) |
|---|---|
| Exploring repo structure / file search | `local_repomap(dir)` (instant, 0 LLM tokens) |
| Reading a file >150 lines to inspect symbols | `local_skeleton(files=[...])` (instant, 0 LLM tokens) |
| Analyzing/extracting from large or multiple files | `local_aide(files=[...], prompt=...)` |
| `grep_search` / `rg` | `local_search(searchDir, pattern, prompt)` |
| `git diff` | `local_diff(repoDir, staged, prompt)` |
| Long build/test `run_command` | `local_run_triage(command, cwd, prompt)` |
| Long context / `/swarm` handoffs | `local_compact(text, goal)` |
| Boilerplate, unit tests, docstrings, diffs, summaries, status text | `local_aide(prompt=...)` |

Keep on the cloud model **only**: final architectural decisions, multi-step tool orchestration, and surgical edits/verification.

## `/swarm` & Subagents (3 Real Local Agents First + Lower-Tier Cloud Workers — Enforced)

When using `/swarm` (Antigravity) or parallel subagents (Cursor):
1. **Split the work and start up to 3 real local agents FIRST** via `local_agent_start(tasks=[{ name, prompt, owns, workspace }])`. Each local agent can read, search, edit its `owns[]` files, and run allow-listed build/test commands with **0 cloud tokens**. A `PreToolUse` hook (`local-aide-swarm-guard`) blocks `swarm{action:"add"}` until `local_agent_start` has run in this conversation.
2. **Add cloud workers for the remaining tasks**: Every cloud worker is automatically forced onto a model **one tier below the orchestrator** per `config.json` (`swarm.modelLadder`). Brief cloud workers not to touch files owned by the local agents, and tell them to use `local_aide` / `local_skeleton` / `local_repomap`.
3. **Collect & verify local work**: Poll `local_agent_status` / `local_agent_wait`, post each local agent's result to the board as `local-1: [done] ...` .. `local-3: [done] ...`, and have the swarm verifier check local work alongside cloud work.
