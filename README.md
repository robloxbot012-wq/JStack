# JStack

Unified agent stack for **Cursor** and **Antigravity** — combining skills, rules, subagents, the custom zero-LLM **Auto-Graphify** engine, the **Local-Aide** MCP/hooks/swarm engine, the native Windows WPF **LocalAideMonitor** dashboard, and the **Qwen4 continuous rsLoRA training & evaluation pipeline**.

## Included Components

- **Skills (65 total)** (`skills/`):
  - All 60 P-Stack skills (`poteto-mode`, `arena`, `architect`, `swarm`, `interrogate`, `unslop`, `bro`, all `principle-*` leaves, and playbooks) with graph-first `worker.md` integration.
  - `local-aide`: local `qwen4` MCP reference manual (`local_analyze`, `local_execute`, `local_agent`) and `/swarm` Stage 1-2 routing.
  - `apple-design`: Apple Human Interface Guidelines review and design skill (all 13 files).
  - `plan`: `/plan` accepts a plan only when the user provides a `/bro` plain copy and a full technical copy. `skills/plan/scripts/require_two_copies.py` rejects a plan that is missing either.
  - `grill-me`: interactive one-question-at-a-time design interview with mandatory `/bro` + Technical dual output.
  - `newproject`: dual-host `/poteto-mode` -> `/grill-me` -> (`/arena` || `/plan`) workflow.
- **Agents (3)** (`agents/`): `poteto-agent`, `comment-sicko`, `local-worker`.
- **Always-On Cursor Rules (2)** (`rules/`): `local-aide.mdc`, `dual-output-bro.mdc` *(auto-graphify rules, skill, and hooks are managed directly by `graphify/auto/installer.py`)*.
- **Custom Auto-Graphify Engine** (`graphify/`):
  - Custom fork of Graphify (`v0.9.130` + `graphify/auto/`) providing zero-LLM-cost auto-updating shared AST codebase graphs (`graphify-out/graph.json`), fast-path Antigravity & Cursor hooks (`hook_fastpath.py`, `adapters.py`, `worker.py`, `delta.py`, `seed.py`, `guardrails.py`), compact rule/skill templates, and `tests/auto/`.
- **Local-Aide Runtime, Dashboard & Qwen4 Training Suite** (`local-aide/`):
  - **MCP Server, Hooks & Swarms** (`local-aide/scripts/`, `local-aide/hooks/`, `local-aide/device-modes/`): Local Ollama `qwen4-35b-a3b:iq4xs` MCP tools, PreToolUse/PostToolUse compression & guard hooks, circuit breaker, cloud gateway, and multi-agent local runners.
  - **LocalAideMonitor Dashboard** (`local-aide/monitor/`): Native Windows WPF app (`LocalAideMonitor.csproj` + xUnit tests) displaying real-time tokens/s, GPU/VRAM graphs, active & recent tasks, cumulative training/testing loss curves, fit verdict & auto-controller status, `±95% CI`, fresh unseen loss, per-category breakdown, and sealed blind audit metrics.
  - **Qwen4 Continuous rsLoRA Training Stack** (`local-aide/training-staging/`): Persistent in-VRAM continuous rsLoRA trainer (`continuous_trainer.py`, `train_lora.py`), streaming 3-part disjoint dataset feeder (`dataset_stream.py`), stratified paired evaluation core (`eval_metrics.py`), bounded overfit/underfit auto-controller (`fit_control.py`), GGUF merge & Ollama promotion gate (`export_adapter.py`, `eval_and_promote.py`, `aa_intelligence_eval.py`), probe benchmarks (`benchmarks/`), and Windows supervisor/setup scripts (`run-training.ps1`, `setup-venv.ps1`, `rollback.ps1`, `cleanup-storage.ps1`).

## Switch Cursor Over to JStack

```powershell
python scripts/install-cursor.py --verify
```

This links `~/.cursor/plugins/local/jstack` to this repo and switches the skills folder Cursor actually loads over to JStack (removing old loose copies). Desktop Cursor uses `~/.cursor/skills/`. A Cursor cloud / Grok image that already has `~/.cursor/skills-cursor` and has no `~/.cursor/skills` or `hooks.json` uses `~/.cursor/skills-cursor` instead. It syncs `rules/*.mdc` and `agents/*.md`. When `hooks.json` and `mcp.json` exist, it leaves them in place and checks they are JSON objects.

## Setup & Verification

See [`local-aide/README.md`](local-aide/README.md) for Local-Aide setup and [`graphify/README.md`](graphify/README.md) for Auto-Graphify editable installation (`pip install -e ./graphify`).

```powershell
# Run Auto-Graphify custom engine tests
python -m pytest graphify/tests/auto

# Run LocalAideMonitor C# unit tests
dotnet test local-aide/monitor/Tests/LocalAideMonitor.Tests.csproj

# Run Qwen4 training evaluation & fit controller Python unit tests
python local-aide/training-staging/tests/test_eval_metrics.py -v
python local-aide/training-staging/tests/test_fit_control.py -v
```
