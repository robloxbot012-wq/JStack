# Hook stdin fixtures

Simulated stdin payloads, one per host and event, shared by the hook contract tests. IDs, prompts and outputs are synthetic (`fixture-*`). Field names follow these sources:

| Host | Source of field names | Confidence |
|---|---|---|
| antigravity | `graphify/graphify/auto/adapters.py` (`parse_antigravity_input`), `prompt-translator/src/adapters/editor-antigravity.mjs`, `local-aide/scripts/post-compress-hook.mjs`; tool args (`Path`, `CommandLine`) match Antigravity's own tool schemas | observed in code that runs today |
| cursor | `parse_cursor_input`, `editor-cursor.mjs`, local-aide guards (`tool_name`, `tool_input`, `workspace_roots`); `tool_output`, `tool_use_id`, `generation_id` from Cursor hook docs | core fields observed; `tool_input` keys for Read/StrReplace and the MCP `tool_name` form are **unverified** |
| claude | Claude Code hook docs (`session_id`, `transcript_path`, `hook_event_name`, `tool_input`, `tool_response`); `graphify/tests/test_hook_*.py` | documented, not run (Claude Code not installed) |
| codex | Codex hook docs as summarized during U2 (`session_id`, `turn_id`, `tool_name`, `tool_input`, `tool_response` string) | **unverified** (Codex not installed) |

Events: `session_start`, `turn_start`, `pre_tool-{read,shell,edit,mcp}`, `post_tool` (a shell call with 40 lines of output). Codex has no built-in read tool, so `codex/pre_tool-read.json` is a `Bash` `cat` call.
