---
trigger: always_on
---

# Local-Aide — AUTOMATIC & MANDATORY

Local-aide is **automatic by default** in all chats and modes—you do NOT need `/local-aide` to start it. **Exception**: If the user explicitly invokes `/local-aide`, that is the opt-out toggle to **disable** local-aide for that session.

Maximize cloud token savings by routing capable non-swarm chores and up to 3 `/swarm` workers to your configured local Ollama model (`%USERPROFILE%\local-aide\config.json`).

## Mandatory Pre-Flight Gate

`PreToolUse` hooks enforce read/write/swarm routing automatically. Before doing ANY of the following in the cloud model, call the local MCP tool **FIRST**:

| Instead of (Cloud-Heavy) | Use (Zero-Cloud-Token Local) |
|---|---|
| Exploring repo structure / `find_by_name` | `local_repomap(dir)` (instant, 0 LLM tokens) |
| Reading a file >150 lines to inspect symbols | `local_skeleton(files=[...])` (instant, 0 LLM tokens) |
| Analyzing/extracting from large or multiple files | `local_aide(files=[...], prompt=...)` |
| `grep_search` / `rg` | `local_search(searchDir, pattern, prompt)` |
| `git diff` | `local_diff(repoDir, staged, prompt)` |
| Long build/test `run_command` | `local_run_triage(command, cwd, prompt)` |
| Long context / `/swarm` handoffs | `local_compact(text, goal)` |
| Parallel `/swarm` work | `local_swarm(tasks=[...])` (up to 3 local workers first) |
| Boilerplate, unit tests, docstrings, summaries, status text | `local_aide(prompt=...)` |

Keep on the cloud model **only**: final architectural decisions, multi-step tool orchestration, and surgical edits/verification. If Ollama is offline or a call fails, continue immediately on the cloud model.
