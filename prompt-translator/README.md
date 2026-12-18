# Prompt Translator

Standalone Node.js v22 prompt translation layer for Antigravity (`PreInvocation`) and Cursor (`beforeSubmitPrompt`).

## What it does

1. Intercepts rough, informal, typo-ridden, or non-English prompts before execution.
2. Reads bounded, read-only workspace context (repo structure, git branch and status, overview doc, and referenced `@file` excerpts with secret redaction).
3. Calls local `qwen4-35b-a3b:iq4xs` (respecting `local-aide` quiet hours and ServerPC LoRA training lockouts) to rewrite your intent into domain-accurate English instructions.
4. Places a brief plain-language explanation in parentheses right next to every introduced technical term.
5. Automatically lets simple conversational questions pass through, auto-applies short unambiguous rewrites without pausing (`reviewMode: "auto"`), and pauses with a clipboard-copied preview only when `qwen4` determines user review or clarification is needed.
6. When local `qwen4` is locked out or unreachable, alerts you with the exact reason and falls back to your active editor model with zero external API keys.

## CLI commands

```powershell
node src/cli/main.mjs install
node src/cli/main.mjs doctor
node src/cli/main.mjs status
node src/cli/main.mjs translate "can we make the model have more generalization in training" --cwd "C:\path\to\repo"
node src/cli/main.mjs disable
node src/cli/main.mjs enable
node src/cli/main.mjs uninstall
```

## Bypass and gating rules

- Prefix `/raw ` to bypass translation on any prompt.
- Pasted or lightly edited pending approvals pass through immediately without looping.
- Pure slash-command turns (such as `/compact` or `/plan`) pass through.
- Prompts over 15 natural-language words always translate (even if starting with `"yes"` or `"ok"`).
- Short confirmations and replies under 4 words or matching closed confirmation phrases pass through.
- Remaining 4 to 15 word prompts translate.
