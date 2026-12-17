# JStack

Unified agent skills, rules, and subagent stack for **Cursor** and **Antigravity**.

## Included Components

- **Skills (64 total):**
  - All 60 P-Stack skills (`poteto-mode`, `arena`, `architect`, `swarm`, `interrogate`, `unslop`, `bro`, all `principle-*` leaves, and playbooks) with graph-first `worker.md` integration.
  - `auto-graphify`: zero-LLM-cost auto-updating shared codebase knowledge graph lookups and exports.
  - `local-aide`: local `qwen4` MCP reference manual (`local_analyze`, `local_execute`, `local_agent`) and `/swarm` Stage 1-2 routing.
  - `apple-design`: Apple Human Interface Guidelines review and design skill (all 13 files).
  - `newproject`: dual-host `/poteto-mode` -> `/grill-me` -> (`/arena` || `/plan`) workflow.
- **Agents (3):** `poteto-agent`, `comment-sicko`, `local-worker`.
- **Always-On Cursor Rules (3):** `auto-graphify.mdc`, `local-aide.mdc`, `dual-output-bro.mdc`.

## Switch Cursor Over to JStack

```powershell
python scripts/install-cursor.py --verify
```

This links `~/.cursor/plugins/local/jstack` to this repo, switches `~/.cursor/skills/` over to JStack junctions (removing old loose copies), syncs `rules/*.mdc` and `agents/*.md`, and preserves your existing `~/.cursor/hooks.json` and `~/.cursor/mcp.json`.
