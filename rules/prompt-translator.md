# Prompt Translator Turn Context

In Cursor (Local, Ubuntu/Linux, and Cloud Mode), at the start of a new user message before answering or calling other tools, call `turn_context` from the `prompt-translator` MCP server once, passing `workspaceRoot`.
- If it returns `[Clarified Prompt]` instructions, treat them as the authoritative clarified meaning of the user's message and execute directly without asking the user to confirm the rewrite.
- If it returns a `[Prompt Translator Fallback ...]` instruction (for example during quiet hours, LoRA training lockout, or when no remote `qwen4` tunnel is reachable in Cloud Mode), follow its single-line fallback banner rule and execute the user's original prompt directly.
- If it returns an `[Auto-Graphify Delta]` section, use it as the latest code-graph changes before broad file reads.
- If it returns `NONE` or the tool is unavailable, proceed with the user's raw message normally.
