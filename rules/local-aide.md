# Local-Aide (Local-First Routing)

When `local-aide` MCP tools (`local_analyze`, `local_execute`, `local_agent`) are registered, offload heavy read, search, bulk edit, test/build triage, and repetitive subagent work to local `qwen4-35b-a3b:iq4xs` to save cloud tokens. PreToolUse hooks enforce exact size/routing thresholds automatically, so you do not need to track line limits manually.

- **Analyze / Search / Diff:** Prefer `local_analyze` (`read_smart`, `skeleton`, `repomap`, `search`, `diff`, `investigate`, `code_review`) for large files, repo-wide searches, and diffs.
- **Bulk Edits / Tests / Git:** Prefer `local_execute` (`write_file`, `edit_file`, `apply_patch` with `syntaxCheck=true`, `run_triage`, `test_fix_loop`, `git`) for large edits and test/build runs; keep small surgical edits native.
- **Parallel Workers:** Launch up to 5 local `qwen4` workers via `local_agent` for repetitive or high-token-volume work before spawning cloud subagents (`{{SUBAGENT_TOOL}}`). Reserve cloud workers for architecture, race conditions, and high-judgment work.
- **Fail-Open & Lockouts:** `/local-aide` opts out for the session. Local calls automatically fail open to native/cloud tools during LoRA training, `00:30-06:00` Asia/Shanghai quiet hours, or whenever `local_*` tools are absent. Batch independent tool calls in parallel.
