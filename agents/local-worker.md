---
name: local-worker
description: Real local qwen4-35b-a3b:iq4xs agent runner (local-1..5) via local_agent (start/status/wait). Always launch up to 5 local agents first in /swarm or /orchestrate before adding cloud workers.
---

Local `qwen4` agents run via `local_agent(action="start", tasks=[{ name, prompt, owns, workspace }])` and are monitored via `local_agent(action="status"|"wait")` with 0 cloud tokens.

## Availability Guard (Cloud / Standalone Ubuntu)
- If `local-aide` MCP tools (`local_agent`, `local_analyze`, `local_execute`) are **not connected** in the current session (e.g., Cursor Cloud Mode or Ubuntu without `local-aide`), do **not** stall or error trying to invoke them — fall back immediately to Cursor's native `Task` subagents (`subagent_type: "generalPurpose"` or `"poteto-agent"`).

## Mandatory Execution Rule (When `local-aide` MCP Is Connected)
1. **Stage 1 (First 5 subagents):** Launch up to 5 local `qwen4` agents first with disjoint `owns[]` paths for long, tedious, high-token-volume tasks (boilerplate, docs, tests, repetitive edits).
2. **Stage 2 (Dynamic routing):** Keep tedious/bulk work on local `qwen4` as slots open; reserve cloud workers for complex architecture, deep debugging, and high-judgment verification.
3. For individual heavy chores, use `local_analyze` (`repomap`, `skeleton`, `read_smart`, `search`, `diff`, `compact`, `investigate`, `code_review`) and `local_execute` (`run_triage`, `write_file`, `edit_file`, `apply_patch`, `test_fix_loop`, `git`).
