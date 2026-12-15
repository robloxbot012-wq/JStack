---
trigger: always_on
---

# Local aide (`qwen4-35b-a3b:iq4xs`) — AUTOMATIC & MANDATORY

Local-aide is **automatic by default** in all chats and modes—the user does NOT need to invoke `/local-aide` to start it. **Exception**: If the user explicitly invokes `/local-aide`, that is the opt-out toggle to **disable** local-aide for that session.

Maximize cloud token savings by routing all capable non-swarm chores and up to 3 `/swarm` (Antigravity) or `/orchestrate` (Cursor) workers to `qwen4-35b-a3b:iq4xs`. **No per-chat or overall cap.** Runs from local disk (`C:\Users\Jaydon\local-aide\`) with zero NAS dependency.

## Mandatory Pre-Flight Gate (All Modes: Agent, Plan, Ask, Debug, `/swarm`, `/orchestrate`)

A `PreToolUse` hook automatically blocks full-file reads >150 lines (narrow `<=120`-line surgical reads are allowed). Before doing ANY of the following in the cloud model, call the local MCP tool (preferred—works in all modes) or `C:\Users\Jaydon\local-aide\local-aide.ps1` **FIRST**:

| Instead of (Cloud-Heavy) | Use (Zero-Cloud-Token Local) |
|---|---|
| Exploring repo structure / `find_by_name` | `local_repomap(dir)` (instant, 0 LLM tokens) |
| Reading a file >150 lines to inspect symbols | `local_skeleton(files=[...])` (instant, 0 LLM tokens) |
| Analyzing/extracting from large or multiple files | `local_aide(files=[...], prompt=...)` |
| `grep_search` / `rg` | `local_search(searchDir, pattern, prompt)` |
| `git diff` | `local_diff(repoDir, staged, prompt)` |
| Long build/test `run_command` | `local_run_triage(command, cwd, prompt)` |
| Long context / `/swarm` handoffs | `local_compact(text, goal)` |
| Boilerplate, unit tests, docstrings, diffs, summaries, status text, secrets | `local_aide(prompt=...)` |

Keep on the cloud model **only**: final architectural decisions, multi-step tool orchestration, and surgical edits/verification.

## Pre-Response Self-Check

Before sending any final response, verify you did **not** self-answer a matching chore without calling the local-aide MCP tools (audited in `C:\Users\Jaydon\local-aide\state\usage.log`; view savings via `C:\Users\Jaydon\local-aide\stats.ps1`).

## `/swarm` & `/orchestrate` (3 Real Local `qwen4` Agents First + Lower-Tier Cloud Workers — Enforced)

When using `/swarm` (Antigravity) or parallel subagents (Cursor):
1. **Split the work and start up to 3 real local `qwen4` agents FIRST** via `local_agent_start(tasks=[{ name, prompt, owns, workspace }])`. Each local agent can read, search, edit its `owns[]` files, and run allow-listed build/test commands with **0 cloud tokens**. A `PreToolUse` hook (`local-aide-swarm-guard`) blocks `swarm{action:"add"}` until `local_agent_start` has run in this conversation.
2. **Add cloud workers for the remaining tasks**: Every cloud worker is automatically forced onto a model **one tier below the orchestrator** on `C:\Users\Jaydon\local-aide\swarm-config.json` (`Claude Opus 5.5 High > Gemini 4 Carbon High > Carbon Medium > Neon High > Neon Medium > Hydrogen High > Hydrogen Medium > Hydrogen Low`). Brief cloud workers not to touch files owned by the local agents, and tell them to use `local_aide` / `local_skeleton` / `local_repomap`.
3. **Collect & verify local work**: Poll `local_agent_status` / `local_agent_wait`, post each local agent's result to the board as `local-1: [done] ...` .. `local-3: [done] ...`, and have the swarm verifier check local work alongside cloud work.

## Supported Environments (ServerPC, Non-ServerPC on LAN, Cloud-Off + LAN-On)

- **ServerPC**: Auto-detects `127.0.0.1:11434` and runs `reuse.mjs` locally.
- **Non-ServerPC on LAN & Cloud-Off + LAN-On**: Uses local SHA256 cache (`C:\Users\Jaydon\local-aide\state\cache\`) first, then `192.168.137.1:11434` over LAN with zero internet/NAS dependency.
- **Fallback & Training/Off-Window Lockout**: Exit `0` is success. When **LoRA training is active (`running`/`evaluating`)** OR during the **off-window / quiet hours (`00:30-06:00 Asia/Shanghai`)**, local `qwen4` models **cannot be used** (MCP/PS1/local-agent calls refuse to touch Ollama) and **do not have to be used** (all `PreToolUse` / `subagentStart` hooks automatically allow direct cloud execution). If ServerPC is off or a call fails, continue immediately on the cloud model. Do not start `busy-work.ps1` on non-ServerPCs.
