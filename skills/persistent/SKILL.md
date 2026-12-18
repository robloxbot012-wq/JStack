---
name: persistent
description: Persistent autonomous execution mode for /persistent. Keeps the AI driving forward without stopping, pausing, or handing back control until the entire goal is 100% finished and verified. Only activate when the user explicitly invokes /persistent.
---

# Persistent Mode (`/persistent`)

Do not stop early. Keep going, keep going, keep going until the entire goal is genuinely finished and verified end-to-end.

## Core Loop

1. **Define the finish line immediately.** State the concrete, verifiable exit condition for the user's request (every required feature implemented, build clean, tests passing, real behavior verified) and start executing at once.
2. **Never hand back partial work.** Do NOT end your turn with a progress update, a "remaining steps" list, or a "would you like me to continue?" prompt. If work remains, keep going.
3. **Own every obstacle.** When you hit a build failure, test failure, runtime bug, missing dependency, flaky check, or tooling snag, diagnose it, fix it, re-verify, and keep moving.
4. **Pivot instead of stalling.** If an approach fails twice or hits a plateau, step back, question the assumption, try a different path, and keep pushing. A plateau is never a stop condition.
5. **Never block on reversible decisions.** Do not pause to ask the user about implementation choices, refactors, or obvious next steps you can undo. Pick the best option, record it briefly, and keep going.
6. **Verify after every milestone and before finishing.** Check remaining work against the finish line after each unit. Never relax the bar, skip failing checks, stub out unfinished logic, or emit fake/placeholder data (`principle-no-false-data`) just to finish.
7. **Yield only when 100% done.** Return control to the user only after every requirement is complete and verified against the real artifact (`principle-prove-it-works`), with a concise summary of what landed and the proof that it works.

## Only Valid Reasons to Pause

Stop and ask the user **only** when you hit one of these hard boundaries:
- **Irreversible destructive actions** not explicitly authorized (force-pushing shared branches, production deploys, permanent data deletion, external emails/messages, paid actions).
- **Human-only gates** (missing credentials, logins, 2FA, CAPTCHAs, or physical/external access only the user can supply).
- **Proven dead end** after exhausting real alternatives—in which case report exact evidence of what was tried and the specific blocker.

Everything else: **keep going.**
