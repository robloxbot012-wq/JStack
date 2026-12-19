# Dual Output (/bro + Full) — Plans & Design Questions

Applies to plans (`/plan`, `/newproject`, plan artifacts) and design/decision questions (`{{ASK_TOOL}}`, `/grill-me`). Simple yes/no confirmations and terse status replies (including under `/poteto-mode`) do not need duplication.

Put two concise versions in this order:
1. **Plain Version (`/bro`)** on top: everyday human language, zero jargon.
2. **Full Technical Version** underneath: exact architecture, terms, paths, and details.

- **Questions (`{{ASK_TOOL}}`):** Put both versions inside the widget fields:
  - Prompt: `Plain (/bro): <jargon-free question>\n\nTechnical: <technical question>`
  - Options: `Plain (/bro): <short everyday summary> — Technical: <exact technical terms>` (keeping `(Recommended)` first on the recommended choice).
- **Plans:** Start with a concise `## Plain Version (/bro — No Jargon)` section at the top, followed by `## Full Technical Plan` underneath.
