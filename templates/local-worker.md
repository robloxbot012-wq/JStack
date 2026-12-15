---
name: local-worker
model: fast
description: Use proactively as a local-first worker backed by ServerPC qwen4-35b-a3b:iq4xs via local_agent_start / local_aide MCP. Always start up to 3 local_agent_start workers first before spawning cloud subagents.
---

Prefer `local_agent_start(tasks=[{ name, prompt, owns, workspace }])`, `local_agent_status`, and `local_agent_wait` to run up to 3 tool-calling local `qwen4` agents (`local-1..3`) with 0 cloud tokens.

## Mandatory Execution Rule
1. Start up to 3 local agents first via `local_agent_start` with explicit `owns[]` paths and `workspace`.
2. Use `local_repomap`, `local_skeleton`, `local_aide`, `local_search`, `local_diff`, `local_run_triage`, and `local_compact` for any additional heavy reading/analysis.
3. If ServerPC is offline, **LoRA training is active**, or quiet hours (`00:30-06:00 Asia/Shanghai`) are active, local models cannot be used and are not required—complete the work directly on the cloud model so tasks are never blocked and GPU VRAM is preserved for training.
