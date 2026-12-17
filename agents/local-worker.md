---
name: local-worker
description: Real local qwen4-35b-a3b:iq4xs agent runner (local-1..4) via local_agent (start/status/wait). Always launch up to 4 local agents first in /swarm or /orchestrate before adding cloud workers.
---

Local `qwen4` agents run via `local_agent(action="start", tasks=[{ name, prompt, owns, workspace }])` and are monitored via `local_agent(action="status"|"wait")` with 0 cloud tokens.

## Mandatory Execution Rule
1. **Stage 1 (First 4 subagents):** Launch up to 4 local `qwen4` agents first with disjoint `owns[]` paths for long, tedious, high-token-volume tasks (boilerplate, docs, tests, repetitive edits).
2. **Stage 2 (Dynamic routing):** Keep tedious/bulk work on local `qwen4` as slots open; reserve cloud workers for complex architecture, deep debugging, and high-judgment verification.
3. For individual heavy chores, use `local_analyze` (`repomap`, `skeleton`, `read_smart`, `search`, `diff`, `compact`, `investigate`, `code_review`) and `local_execute` (`run_triage`, `write_file`, `edit_file`, `apply_patch`, `test_fix_loop`, `git`).
