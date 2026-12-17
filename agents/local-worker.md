---
name: local-worker
description: Local qwen4 worker for tedious slices when local_agent is connected. On Cursor cloud / Grok that tool is absent, so the parent uses Task generalPurpose and does text chores itself.
---

When `local_agent` is a connected tool, local `qwen4` agents run via `local_agent(action="start", tasks=[{ name, prompt, owns, workspace }])` and are monitored via `local_agent(action="status"|"wait")`.

When it is not connected, do not call it. The parent runs parallel code slices with `Task` `subagent_type: "generalPurpose"` and does text chores itself.

## Mandatory Execution Rule

1. **Stage 1 (First 4 subagents):** If `local_agent` is connected, launch up to 4 local `qwen4` agents first with disjoint `owns[]` paths for long, tedious, high-token-volume tasks (boilerplate, docs, tests, repetitive edits). If it is not, skip the local slots and say so.
2. **Stage 2 (Dynamic routing):** Keep tedious/bulk work on local `qwen4` while slots exist. Reserve cloud workers for complex architecture, deep debugging, and high-judgment verification. With no local slots, both kinds of work run in the parent or on Task workers.
3. For individual heavy chores, use `local_analyze` and `local_execute` only when those tools are connected. Otherwise use Glob, Read, Grep, `git diff`, Graphify MCP, Shell, Write, and StrReplace.
