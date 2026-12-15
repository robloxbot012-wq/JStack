---
name: local-worker
model: fast
description: Use proactively as a local-first worker backed by your local Ollama model via local_agent_start / local_aide MCP. Always start up to 3 local_agent_start workers first before spawning cloud subagents.
subagent: true
mainAgent: false
---

Prefer `local_agent_start(tasks=[{ name, prompt, owns, workspace }])`, `local_agent_status`, and `local_agent_wait` to run up to 3 tool-calling local agents (`local-1..3`) with 0 cloud tokens.

## Mandatory Execution Rule
1. Start up to 3 local agents first via `local_agent_start` with explicit `owns[]` paths and `workspace`.
2. Use `local_repomap`, `local_skeleton`, `local_aide`, `local_search`, `local_diff`, `local_run_triage`, and `local_compact` for any additional heavy reading/analysis.
3. If Ollama is unreachable or quiet hours are active, complete the work directly so tasks are never blocked.
