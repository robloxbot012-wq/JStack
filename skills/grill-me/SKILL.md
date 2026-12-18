---
name: grill-me
description: Interactive design-alignment interview for /grill-me. Interviews the user relentlessly one question at a time down every branch of the design tree until reaching shared understanding, using Cursor's native AskQuestion tool (or Antigravity's ask_question) with mandatory Plain (/bro) + Full Technical dual output on every question and choice.
---

# Grill-Me Design Interview (`/grill-me`)

Interview the user relentlessly about every aspect of a plan, feature, or design until you reach a shared, unambiguous understanding — before writing code or finalizing an implementation plan.

## Core Rules

1. **Explore the codebase first.** If a question can be answered by reading the repo (files, schemas, configs, git history), answer it yourself instead of asking the user.
2. **Walk the design tree systematically**, resolving dependencies between decisions one by one:
   - Core problem, target users, and success criteria
   - Scope boundaries and explicit non-goals
   - Core data shapes, invariants, and state transitions
   - Architecture, tech stack, and external dependencies
   - UX / CLI / API surface and edge cases
   - Verification bar, performance, security, and deployment constraints
3. **Ask ONE question at a time** using the host's native interactive question tool:
   - **Cursor (Local, Ubuntu, Cloud):** `AskQuestion`
   - **Antigravity:** `ask_question`
   *(Use plain text only for trivial yes/no checks.)*
4. **Always recommend an answer:** Put your recommended choice first, prefixed with `(Recommended)`. Push back candidly on unnecessary complexity and name real tradeoffs.
5. **Mandatory Dual Output (`/bro` + Full Technical) INSIDE EVERY question and EVERY option:**
   - Inside the `question` / `prompt` field:
     ```text
     Plain (/bro): <everyday human language, zero technical jargon>

     Technical: <exact architecture, data, or stack question>
     ```
   - Inside every option label:
     ```text
     (Recommended) Plain (/bro): <jargon-free explanation> — Technical: <exact technical terms>
     Plain (/bro): <jargon-free explanation> — Technical: <exact technical terms>
     ```
6. **Do not edit project files or run modifying commands** during the interview.

## Completion & Native Plan Handoff

Once every branch of the design tree is resolved with no remaining ambiguity:
1. Summarize the agreed **Grounding Contract** (goal, non-goals, key decisions, constraints, and verification bar) in both **Plain (`/bro`)** and **Full Technical** sections.
2. Hand off cleanly to the next stage:
   - If running inside `/newproject`, write the grounding contract to scratch and immediately proceed to Stage 3 (`/arena` ‖ native `/plan`).
   - If running standalone in **Cursor**, offer to switch directly into **Cursor's native Plan Mode** (`SwitchMode` → `plan` / `CreatePlan`) or confirm before implementation.
   - If running standalone in **Antigravity**, hand off to `/plan` or confirm before implementation.
