---
name: grill-me
description: Interactive design-alignment interview for /grill-me. Interviews the user relentlessly one question at a time down every branch of the design tree until reaching shared understanding, with mandatory Plain (/bro) + Full Technical dual output on every question and choice.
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
3. **Ask ONE question at a time** using `AskQuestion`. This environment has no `ask_question` tool. Put the question in `prompt` and each choice in `options[].label`. A yes/no check is two options. Use a chat question only when the decision is not a choice list.
4. **Always recommend an answer:** Put your recommended choice first, prefixed with `(Recommended)`. Push back candidly on unnecessary complexity and name real tradeoffs.
5. **Mandatory Dual Output (`/bro` + Full Technical) on EVERY question and choice:**
   - Inside the AskQuestion `prompt`:
     ```text
     Plain (/bro): <everyday human language, zero technical jargon>

     Technical: <exact architecture, data, or stack question>
     ```
   - Inside every option `label`:
     ```text
     (Recommended) Plain (/bro): <jargon-free explanation> — Technical: <exact technical terms>
     Plain (/bro): <jargon-free explanation> — Technical: <exact technical terms>
     ```
6. **Do not edit project files or run modifying commands** during the interview.

## Completion

Once every branch of the design tree is resolved with no remaining ambiguity:
1. Summarize the agreed **Grounding Contract** (goal, non-goals, key decisions, constraints, and verification bar) in both **Plain (`/bro`)** and **Full Technical** sections.
2. Hand off cleanly to `/plan` (or the next stage of `/newproject`) or ask the user to confirm before implementation.
