---
name: antigravity-bridge
description: "List and invoke Antigravity skills from a Cursor chat. Use when the user asks for an Antigravity skill, a ~/.gemini skill, a builtin skill, a .agents skill, or a skill Antigravity loads that this chat's skill list does not show."
---

# Antigravity skills from this chat

Antigravity resolves a skill by the frontmatter `name` in `SKILL.md`. This chat does not load `C:\Users\Jaydon\.gemini\antigravity\builtin\skills`, `C:\Users\Jaydon\.gemini\config\plugins`, or `C:\Users\Jaydon\.gemini\config\skills`. Run the bridge. Do not copy those trees into `skills-cursor`.

From the JStack repo root:

## List

```bash
python3 scripts/antigravity_bridge.py list --json
```

## Invoke

```bash
python3 scripts/antigravity_bridge.py invoke NAME
```

`NAME` is the frontmatter `name`. Stdout is the skill file. Follow that file. On stderr, `cursor tool:` lines are the stand-ins this chat has:

- `ask_question` → `AskQuestion`
- `update_steps` → `TodoWrite`
- `invoke_subagent` → `Task`
- `ArtifactMetadata` → write the markdown file. Plan and walkthrough go to `.jstack/implementation_plan.md` and `.jstack/walkthrough.md`.

A skill that exists in this checkout, such as `bro` or `newproject`, invokes from `skills/`. Stderr says `jstack-checkout` when that is the source. That file is the repo copy. It is not the older plugin copy Antigravity has loaded on the PC.

## Run a bundled script

```bash
python3 scripts/antigravity_bridge.py run NAME -- scripts/relative.py [args]
```

The script path stays inside the skill directory.

## When the name is only on the PC

`invoke` exits 3 and prints the gap. Builtin names such as `antigravity_guide`, `principle-no-false-data` from pstack 0.15.51, and `rea` are in that gap. Say the gap. Leave the skill text uninvented. A mounted profile is `--home DIR` or `ANTIGRAVITY_HOME`. A workspace is `--project DIR`.
