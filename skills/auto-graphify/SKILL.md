---
name: auto-graphify
description: "Shared auto-updating codebase graph (AST-only). Invoke for manual semantic extraction (docs/PDFs/images), HTML/wiki export, or auto-graphify status."
---

# Auto-Graphify

Auto-Graphify keeps one shared knowledge graph at `graphify-out/graph.json` per repository, automatically updated on code edits and turn starts with zero LLM cost and shared across all Antigravity and Cursor conversations.

## Fast Graph-First Commands (Preferred Over Raw File Reads)

```text
{{PYTHON_EXE}} -m graphify def NAME                 # symbol definition file:line
{{PYTHON_EXE}} -m graphify callers NAME             # callers (cross-checked with rg)
{{PYTHON_EXE}} -m graphify callees NAME             # callees of NAME
{{PYTHON_EXE}} -m graphify outline FILE             # file symbols with line numbers
{{PYTHON_EXE}} -m graphify importers FILE           # files importing FILE
{{PYTHON_EXE}} -m graphify chain FROM TO            # call path from FROM to TO
{{PYTHON_EXE}} -m graphify tests NAME               # tests covering NAME
{{PYTHON_EXE}} -m graphify query "QUESTION"         # scoped subgraph for cross-file questions
{{PYTHON_EXE}} -m graphify section "HEADING"        # exact markdown section text
```

## Auto-Graphify Management Commands

```text
{{PYTHON_EXE}} -m graphify auto status              # inspect plugin, hooks, and current repo graph state
{{PYTHON_EXE}} -m graphify auto seed                # print the compact <=1,500-token structural map
{{PYTHON_EXE}} -m graphify auto delta               # print latest <=300-token symbol delta
{{PYTHON_EXE}} -m graphify auto refresh             # force an immediate AST refresh (no LLM cost)
{{PYTHON_EXE}} -m graphify install-auto --targets antigravity,cursor --cleanup-legacy
{{PYTHON_EXE}} -m graphify uninstall-auto --targets antigravity,cursor
```

## Explicit Semantic Extraction and Visual Exports

Auto-updates are AST-only (zero API/LLM cost). Run explicit exports or full semantic extraction only when needed:
- HTML visualization: `{{PYTHON_EXE}} -m graphify export html`
- Agent wiki: `{{PYTHON_EXE}} -m graphify export wiki`
- Full semantic extraction (docs, PDFs, images): `{{PYTHON_EXE}} -m graphify extract .`
