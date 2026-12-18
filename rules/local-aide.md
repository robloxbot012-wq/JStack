# Local-Aide & Token Hygiene

- **When `local-aide` MCP tools are connected** (`local_analyze`, `local_execute`, `local_agent`):
  - Opt-out: `/local-aide`. Lockout: LoRA training or 00:30-06:00 Asia/Shanghai.
  - Tools: `local_analyze` (`read_smart`, `skeleton`, `repomap`, `search`, `diff`, `compact`, `investigate`, `code_review`), `local_execute` (`run_triage`, `write_file` >150L, `edit_file`, `apply_patch`, `test_fix_loop`, `git`), `local_agent` (`start`/`status`/`wait`/`swarm`).
  - Tiering: local `qwen4` -> mid-tier -> frontier; first 5 `/swarm` or `/orchestrate` workers MUST be local `qwen4`.
- **In Cloud Mode or remote environments without `local-aide` MCP**:
  - Do not attempt to call `local_*` tools if they are not registered in the session; proceed directly with native editor/cloud tools.
- **All modes (Local, Remote, Cloud)**:
  - Batch independent tool calls in parallel; suggest `/compact` around 35-40 turns.
