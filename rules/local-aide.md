# Local-Aide & Token Hygiene (v5 Local-First Routing)

- **When `local-aide` MCP tools are connected** (`local_analyze`, `local_execute`, `local_agent`), **offload busy work to local `qwen4-35b-a3b:iq4xs` FIRST (0 cloud tokens)** instead of burning cloud tokens with native tools:
  - **Read / Explore / Search / Diff:** Call `local_analyze` (`read_smart`, `skeleton`, `repomap`, `search`, `diff`, `investigate`, `code_review`) FIRST for any source file >150 lines, multi-file audits, workspace searches, or diffs. Use native read only for <=120-line surgical slices (max 2 narrow reads before calling `local_analyze`).
  - **Write / Edit:** Call `local_execute` (`write_file`, `edit_file`, `apply_patch` with `syntaxCheck=true`) for new source files >60 lines, multi-hunk edits (>2 hunks), or >40-line replacements. Keep tiny surgical edits (<=40 lines, <=2 hunks) native to avoid retry overhead.
  - **Tests / Builds / Git:** Call `local_execute` (`run_triage`, `test_fix_loop`) for test suites, builds, and lints (`npm test`, `node --test`, `pytest`, `dotnet test`, `vitest`, `jest`, `cargo test`, `tsc`, `eslint`, `ruff`), and `local_execute(mode="git")` for commits/pushes.
  - **Subagents / Swarms:** ALWAYS launch up to 5 free local `qwen4` workers via `local_agent(action="start", ...)` FIRST for tedious, repetitive, or bulk coding/docs/test tasks before spawning cloud subagents (`{{SUBAGENT_TOOL}}`). Reserve cloud workers for complex architecture, race conditions, and high-judgment work.
  - **Opt-out & Lockouts:** `/local-aide` disables local-aide for this session. Local LLM calls are disabled during LoRA training or `00:30-06:00` Asia/Shanghai (fail open to cloud).
- **In Cloud Mode or remote environments without `local-aide` MCP:**
  - Do not attempt to call `local_*` tools if they are not registered in the session; proceed directly with native editor/cloud tools.
- **All modes (Local, Remote, Cloud):**
  - Batch independent tool calls in parallel; suggest `/compact` around 35-40 turns.
