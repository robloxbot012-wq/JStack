# Auto-Graphify (Always-On)

Shared AST graph at `graphify-out/graph.json` auto-refreshes on edits via hooks (zero LLM cost). CLI: `{{PYTHON_EXE}} -m graphify`.

- Check injected `[Auto-Graphify Map]` and `[Auto-Graphify Delta]` before broad code searches or multi-file reads; use terse lookups (`def`, `callers`, `callees`, `outline`, `importers`, `tests`, `chain`, `query`, `path`, `section`, or `local_analyze(mode="investigate")`) to jump straight to relevant line ranges.
- Skip full `/graphify` rebuilds unless semantic extraction on docs, PDFs, or images is explicitly needed.
