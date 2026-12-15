---
name: local-aide
disable-model-invocation: true
description: 'OPT-OUT TOGGLE: Local-aide is AUTOMATIC by default via always-on rules and PreToolUse hooks. Invoke /local-aide ONLY when you want the AI to NOT use local-aide and instead run everything directly on the cloud model.'
---

# `/local-aide` — Disable Local-Aide Routing (Opt-Out)

Local-aide is **automatic by default** in all chats and modes.

When the user invokes `/local-aide`:
1. **Do NOT call** `local_aide`, `local_skeleton`, `local_repomap`, `local_search`, `local_diff`, `local_run_triage`, `local_compact`, `local_swarm`, `local-worker`, or `local-aide.ps1` for this session.
2. Execute all reading, searching, coding, and writing **directly on the cloud model** (hooks automatically allow reads/writes/swarms when `/local-aide` is invoked).
3. Acknowledge briefly that local-aide routing is disabled for this session.
