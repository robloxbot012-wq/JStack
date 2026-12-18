# Auto-Graphify (Always-On)

Shared AST graph at `graphify-out/graph.json` auto-refreshes on edits (zero LLM cost).
CLI: `{{PYTHON_EXE}} -m graphify` (apply in main chat and every subagent).

1. Use injected `[Auto-Graphify Map]` and `[Auto-Graphify Delta]` first; if unseen in this chat, run `auto seed`.
2. Before broad file reads or grep searches, run terse lookups: `def NAME`, `callers NAME`, `callees NAME`, `outline FILE`, `importers FILE`, `tests NAME`, `chain A B`, `query "Q"`, `path "A" "B"`, `section "H"` (or `local_analyze(mode="investigate")`).
3. Read files only with targeted line ranges returned by Graphify.
4. Never run full `/graphify` rebuilds unless semantic extraction on docs, PDFs, or images is explicitly needed.
