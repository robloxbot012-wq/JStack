---
name: plan
description: Slash command /plan. Accept a plan only when the user provides two copies — one /bro plain-language copy and one full technical copy. Only activate when the user explicitly invokes /plan.
disable-model-invocation: true
---

# Plan (`/plan`)

Read [`../bro/SKILL.md`](../bro/SKILL.md) before you judge the plain copy. That file is the whole style. Its behavior is the behavior you use: restate the plan with no jargon, in plain language, simply and concisely, like one human talking to another. Do not add style rules. Do not invent a second plain voice.

## Both copies are required

On standalone `/plan`, the user must provide both copies in the message, or in one markdown file they name. You do not write either copy for them.

1. **Plain copy (`/bro`).** A restate of the plan using [`../bro/SKILL.md`](../bro/SKILL.md).
2. **Full copy.** The same plan with all technical detail.

Use these headings. The plain copy comes first:

```markdown
## Plain Version (/bro — No Jargon)

...

## Full Technical Plan

...
```

## Enforcement

1. If the plan is only in the message, write it to a temp file unchanged.
2. Run `python3 scripts/require_two_copies.py <file>` from this skill directory (`skills/plan/` in the repo, or the installed `plan` skill folder). This Cursor cloud image has no `python` on PATH. Where `python3` is absent, use `python`.
3. If the script exits non-zero, show its message and stop. Ask only for the missing or empty copy. Do not draft it, do not restate the full copy yourself, and do not implement.
4. If the script exits 0, judge the plain section against [`../bro/SKILL.md`](../bro/SKILL.md) only. If it uses jargon, or it is not a plain restate of the full copy, stop and ask the user to rewrite that copy with `/bro`. Do not rewrite it yourself.
5. When both copies pass, that text is the plan. Do not implement until the user approves it.

`/newproject` is the exception that writes both sections itself. It must still apply [`../bro/SKILL.md`](../bro/SKILL.md) for the plain section and pass `scripts/require_two_copies.py` before the plan is submitted. Standalone `/plan` never fills a missing copy.
