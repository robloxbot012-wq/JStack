---
name: auto-graphify
description: "Shared auto-updating codebase graph (AST-only). Invoke for manual semantic extraction (docs/PDFs/images), HTML/wiki export, or auto-graphify status."
---

# Auto-Graphify

Auto-Graphify keeps one shared knowledge graph at `graphify-out/graph.json` per repository, automatically updated on code edits and turn starts with zero LLM cost and shared across all Antigravity and Cursor conversations.

## Fast Graph-First Commands (Preferred Over Raw File Reads)

```text
C:\Users\Jaydon\AppData\Local\Python\pythoncore-3.14-64\python.exe -m graphify def NAME                 # symbol definition file:line
C:\Users\Jaydon\AppData\Local\Python\pythoncore-3.14-64\python.exe -m graphify callers NAME             # callers (cross-checked with rg)
C:\Users\Jaydon\AppData\Local\Python\pythoncore-3.14-64\python.exe -m graphify callees NAME             # callees of NAME
C:\Users\Jaydon\AppData\Local\Python\pythoncore-3.14-64\python.exe -m graphify outline FILE             # file symbols with line numbers
C:\Users\Jaydon\AppData\Local\Python\pythoncore-3.14-64\python.exe -m graphify importers FILE           # files importing FILE
C:\Users\Jaydon\AppData\Local\Python\pythoncore-3.14-64\python.exe -m graphify chain FROM TO            # call path from FROM to TO
C:\Users\Jaydon\AppData\Local\Python\pythoncore-3.14-64\python.exe -m graphify tests NAME               # tests covering NAME
C:\Users\Jaydon\AppData\Local\Python\pythoncore-3.14-64\python.exe -m graphify query "QUESTION"         # scoped subgraph for cross-file questions
C:\Users\Jaydon\AppData\Local\Python\pythoncore-3.14-64\python.exe -m graphify section "HEADING"        # exact markdown section text
```

## Auto-Graphify Management Commands

```text
C:\Users\Jaydon\AppData\Local\Python\pythoncore-3.14-64\python.exe -m graphify auto status              # inspect plugin, hooks, and current repo graph state
C:\Users\Jaydon\AppData\Local\Python\pythoncore-3.14-64\python.exe -m graphify auto seed                # print the compact <=1,500-token structural map
C:\Users\Jaydon\AppData\Local\Python\pythoncore-3.14-64\python.exe -m graphify auto delta               # print latest <=300-token symbol delta
C:\Users\Jaydon\AppData\Local\Python\pythoncore-3.14-64\python.exe -m graphify auto refresh             # force an immediate AST refresh (no LLM cost)
C:\Users\Jaydon\AppData\Local\Python\pythoncore-3.14-64\python.exe -m graphify install-auto --targets antigravity,cursor --cleanup-legacy
C:\Users\Jaydon\AppData\Local\Python\pythoncore-3.14-64\python.exe -m graphify uninstall-auto --targets antigravity,cursor
```

## Explicit Semantic Extraction and Visual Exports

Auto-updates are AST-only (zero API/LLM cost). Run explicit exports or full semantic extraction only when needed:
- HTML visualization: `C:\Users\Jaydon\AppData\Local\Python\pythoncore-3.14-64\python.exe -m graphify export html`
- Agent wiki: `C:\Users\Jaydon\AppData\Local\Python\pythoncore-3.14-64\python.exe -m graphify export wiki`
- Full semantic extraction (docs, PDFs, images): `C:\Users\Jaydon\AppData\Local\Python\pythoncore-3.14-64\python.exe -m graphify extract .`
