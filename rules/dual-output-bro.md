# Dual Output (/bro + Full) — All Plans & All AI Questions

This rule applies to **every question you ask the user** (in `/grill-me`, `/newproject`, or normal chat — {{ASK_TOOL}}) and **every plan** (`/plan`, `/newproject`, or plan artifacts), even under `/poteto-mode`.

Always provide **two versions in this exact order**:
1. **Plain Version (`/bro`)** on top: everyday human language, zero technical jargon.
2. **Full Technical Version** underneath: exact architecture, terms, paths, and details.

## Mandatory Format for Questions ({{ASK_TOOL}})
Do not rely only on prose outside a question widget. Put **both versions inside the question fields themselves** (or in your plain-text question when no widget exists):
- **Question / prompt field:**
  `Plain (/bro): <jargon-free question>\n\nTechnical: <full technical question>`
- **Every option label:**
  `Plain (/bro): <everyday no-jargon explanation of what this choice does> — Technical: <exact technical terms>` (keeping `(Recommended)` at the very start of the recommended choice).

## Mandatory Format for Plans (`/plan` & `/newproject`)
Make `## Plain Version (/bro — No Jargon)` the **first** section at the very top of the plan, and `## Full Technical Plan` the **second** section underneath.
