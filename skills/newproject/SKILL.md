---
name: newproject
description: Orchestrated new-project workflow for /newproject. Runs /poteto-mode first, then /grill-me, then /arena and /plan simultaneously so Arena shapes the implementation plan. Only activate when the user explicitly invokes /newproject.
---

# New Project Workflow (`/newproject`)

Chains `/poteto-mode` → `/grill-me` → (`/arena` ‖ `/plan`) in strict order so
that Poteto mode governs the whole run, Grill-Me nails down requirements, and
Arena runs concurrently with Plan research to directly shape the final
Implementation Plan.

Standalone `/poteto-mode`, `/grill-me`, `/arena`, and `/plan` remain unchanged.

## Execution Order (Strict)

```text
1. /poteto-mode   ──► Activate first; stays active for the entire session
        │
        ▼
2. /grill-me      ──► Interview one question at a time until design tree is resolved
        │             Write shared grounding contract
        ▼
3. /arena ‖ /plan ──► Trigger SIMULTANEOUSLY:
   ├─ Track A (/arena): Frame rubric → Fan out N parallel candidates → Cross-judge → Pick & Graft
   └─ Track B (/plan):  Research workspace & draft plan skeleton concurrently
        │
        ▼  (Synchronize: Arena synthesis feeds directly into Plan)
   Finalize .jstack/implementation_plan.md → STOP for approval in chat
        │
        ▼
4. Execute & Verify ──► Only after explicit user approval → produce walkthrough.md
```

**Hard rules:**
- Never skip or reorder stages.
- Never modify project files or run modifying commands before explicit user
  approval of `implementation_plan.md`.
- Never finalize `implementation_plan.md` before Arena's synthesis completes.

---

## Stage 1: Activate `/poteto-mode` (First)

1. Read `../poteto-mode/SKILL.md` (sibling inside JStack) in full before doing anything else. (If running outside JStack, locate `poteto-mode/SKILL.md` under `~/.cursor/skills-cursor/`, `~/.cursor/skills/`, `~/.cursor/plugins/local/jstack/skills/`, `~/.gemini/config/plugins/`, or workspace `.agents/skills/`.)
2. Adopt Poteto mode for the entire `/newproject` session: its Non-negotiables,
   Principles (read each leaf `principle-*.md` you apply before citing it),
   Autonomy rules, Subagents kickoff rule, and concise writing style.
3. Call `TodoWrite` with the workflow stages:
   - `Activate Poteto mode` (`in_progress`)
   - `Run Grill-Me design interview` (`pending`)
   - `Run Arena and Plan research simultaneously` (`pending`)
   - `Synthesize Arena into Implementation Plan` (`pending`)
   - `Execute and verify after approval` (`pending`)
4. Per Poteto mode's first-message rule, briefly restate the user's goal (if
   provided with `/newproject`) and transition immediately into Stage 2.

---

## Stage 2: Run `/grill-me` Session (Second)

Mark `Activate Poteto mode` done and `Run Grill-Me design interview` in progress.

Interview the user about every aspect of the project until reaching a shared
understanding:

- Walk down each branch of the design tree systematically:
  1. Core problem, target users, and success criteria
  2. Scope boundaries and explicit non-goals
  3. Core data shapes, invariants, and state transitions
  4. Tech stack, runtime environment, and external dependencies
  5. UX / interface / CLI / API surface
  6. Constraints (performance, security, deployment, budget, verification bar)
- Resolve dependencies between decisions one by one.
- **Ask questions one at a time** using `AskQuestion` (this environment has no `ask_question` tool). Each question needs at least two options. Put the recommended option first with `(Recommended)`.
- **Mandatory Dual Output (`/bro` + Full) on EVERY question:** For every single Grill-Me question, always present **two versions** in this exact order (in the message right above/with `AskQuestion`):
  1. **Plain Version (`/bro` — Top):** Plain, everyday human language with **no technical jargon** explaining what is being decided and what each choice means.
  2. **Full Version (Bottom):** The complete technical version with exact architecture, data, or stack terminology.
- Put your recommended choice first, prefixed with `(Recommended)`, applying
  Poteto mode candor (push back on unnecessary complexity; name tradeoffs).
- If a question can be answered by inspecting the current workspace/codebase,
  inspect the codebase instead of asking the user.

### Stage 2 Exit Gate — Shared Grounding Contract

Once all branches are resolved, write a concise grounding contract to
`.jstack/scratch/newproject-grounding.md` containing:
- Goal, users, and non-goals
- Confirmed decisions across all design-tree branches
- Core data shapes and invariants
- Chosen stack, tooling, and constraints
- Concrete verification / acceptance criteria

Both `/arena` and `/plan` consume this exact file as their shared contract.

---

## Stage 3: Run `/arena` and `/plan` Simultaneously

Mark `Run Grill-Me design interview` done and
`Run Arena and Plan research simultaneously` in progress.

Immediately launch **both** tracks in parallel so Arena directly influences the
Plan.

### 3.0 Load Arena

Read `../arena/SKILL.md` (sibling inside JStack) in full. (Fallback: locate `arena/SKILL.md` under `~/.cursor/skills-cursor/`, `~/.cursor/skills/`, `~/.cursor/plugins/local/jstack/skills/`, or `~/.gemini/config/plugins/`.)

### Track A — `/arena` (Parallel Competing Proposals)

1. **Phase A (Frame):**
   - State the design artifact every candidate must produce from
     `.jstack/scratch/newproject-grounding.md` (system
     architecture, core data shapes & module boundaries, file layout,
     implementation sequence, tradeoffs, and verification plan).
   - Derive 3–6 concrete, gradeable rubric criteria for this project (kept for
     judging; candidates see only the grounding contract and task).
   - Assign isolated output paths:
     `.jstack/scratch/arena-newproject/candidate-1.md`,
     `candidate-2.md`, `candidate-3.md` (or separate git worktrees if
     prototyping runnable code). This environment has no Antigravity
     `Workspace: "branch"`. Do not set Task `environment` to `cloud` unless
     the user asked for a cloud subagent. For an isolated worktree, use
     `subagent_type: "best-of-n-runner"`.
2. **Phase B (Fan out — same turn):**
   - Launch N parallel subagents (default 3) in one turn via `Task`
     (`subagent_type: "generalPurpose"`). `poteto-agent` is not a registered
     subagent type here, and there is no `invoke_subagent`.
   - **Mandatory line 1 of every subagent prompt:**
     `Read <abs-path-to-poteto-mode-dir>/worker.md before anything else.`
     Include the absolute path to `poteto-mode/SKILL.md`, the path to
     `newproject-grounding.md`, and the candidate's dedicated output path.
   - Require each candidate to output its full design proposal plus a short
     rationale naming alternatives considered and rejected.

### Track B — `/plan` (Concurrent Research & Draft Skeleton)

Read `../plan/SKILL.md` and `../bro/SKILL.md`. Research can start immediately.
The written plan is invalid until `python3 skills/plan/scripts/require_two_copies.py`
passes. This image has `python3` and no `python` on PATH. Use `python` only where `python3` is absent. Under `/newproject` you write both required sections: the plain section
by applying `../bro/SKILL.md` to restate the full plan, then `## Full Technical Plan`.
Standalone `/plan` does not draft either copy — the user provides both.

**While Arena candidates run in the background**, do NOT sit idle — run `/plan`'s
research and drafting track concurrently:

1. Thoroughly inspect the workspace (existing files, git status, package
   manifests, build/test tooling, environment, and relevant docs/APIs).
2. Give brief verbal updates on research findings as you go.
3. Draft the non-contested scaffolding of the plan (Goal Description,
   Constraints & Grounding, Workspace/Environment Baseline, and Verification
   harness baseline) in scratch notes or a working plan outline, keeping
   architectural choices and `Proposed Changes` open for Arena's verdict.

> **Synchronization Gate:** Do **not** finalize or submit
> `.jstack/implementation_plan.md`
> until Track A completes synthesis. There is no `RequestFeedback` flag.

### Convergence — Arena Influences the Plan

Mark `Run Arena and Plan research simultaneously` done and
`Synthesize Arena into Implementation Plan` in progress.

Once all Arena candidates complete (proceed with N-1 and note any dropout):

1. **Arena Phase C (Cross-judge):** Spawn one judge with `Task`
   (`subagent_type: "generalPurpose"`, and say read-only in the prompt) to
   score each candidate by path label against every rubric criterion and
   recommend a base. (Check `~/.cursor/rules/pstack-models.mdc` if present.
   This environment has no Antigravity `invoke_subagent` models. If Task
   rejects a slug, use the nearest listed slug of the same family or omit
   `model`, and note whether vendor diversity applied.)
2. **Arena Phase D (Pick a base):** Read every candidate end to end, score
   criterion by criterion against the rubric, compare with the cross-judge, and
   pick the base a future maintainer can extend most cleanly without breaking
   invariants.
3. **Arena Phase E (Graft):** Walk each losing candidate once more for the 1–2
   strongest ideas worth porting. Fold grafts into the chosen base coherently
   from first principles (do not paste mechanically). Note consensus if
   candidates converged; if they wildly diverged due to under-specification,
   clarify the missing branch with the user before locking the plan.
4. **Write `.jstack/implementation_plan.md`:**
   Use `Write`. This environment has no `write_file` tool and no `ArtifactMetadata`.
   **Mandatory Dual Output (`/bro` + Full):** Put both required copies in the file, plain copy first. The plain copy is a restate of the full plan using `../bro/SKILL.md` only. Do not invent a second plain style.
   - `## Plain Version (/bro — No Jargon)` (the **first** section)
   - `## Full Technical Plan` containing the full `/plan` + Arena structure:
     - `### Goal Description`
     - `### User Review Required` (breaking decisions, tradeoffs, alerts)
     - `### Open Questions` (only if any remain)
     - `### Arena Synthesis & Architectural Decisions` (rubric, scoring summary,
       winning base + why, cross-judge verdict, each graft + source candidate,
       rejected alternatives + why, convergence/dropouts)
     - `### Proposed Changes` (built from the winning base + grafts; grouped by
       component with `[NEW]`, `[MODIFY]`, `[DELETE]`, explicit interfaces, data
       shapes, diffs/snippets, and mermaid diagram where helpful)
     - `### Verification Plan` (`#### Automated Tests` with exact commands and
       `#### Manual Verification` with real-artifact checks)
   Run `python3 skills/plan/scripts/require_two_copies.py` on the draft. If it exits non-zero, the plan is not ready. Fix the two sections and run it again.
   Only after it prints `ok` is the plan ready to show the user. Do not call `write_file`. There is no `RequestFeedback` flag. Stop in chat for approval.
5. Do **not** re-summarize the full plan artifact in your chat reply. Point the
   user to `implementation_plan.md` and highlight only key decisions or open
   questions.
6. **STOP** and wait for explicit user approval before editing project files or
   running modifying commands.

---

## Stage 4: Post-Approval Execution & Verification

Only after the user explicitly approves the plan:

1. Mark `Synthesize Arena into Implementation Plan` done and
   `Execute and verify after approval` in progress.
2. Execute the approved plan under Poteto mode discipline (and any active
   workspace rules such as `local-aide` and `graphify`).
3. Verify against the real artifact (Arena Phase F + Poteto mode **Prove It
   Works** + `/plan` Verification Plan). If verification exposes a design flaw
   the arena missed, fix the root cause instead of papering over it.
4. Create `.jstack/walkthrough.md` with `Write`, documenting changes made, what was tested, and
   verification evidence.
5. Mark all steps done in `TodoWrite`.

---

## Dual-Host Tool Mapping (Cursor cloud / Grok and Antigravity)

Follow the Cursor cloud / Grok column. The steps above already do. Antigravity names are the other host's tools, not calls to make here.

- **Cursor cloud / Grok (this runtime):**
  - Subagents -> `Task` with `subagent_type: "generalPurpose"`. `poteto-agent` is not registered. Line 1 of every kickoff is still `Read <abs-poteto-mode-dir>/worker.md before anything else.`
  - User interview -> `AskQuestion`.
  - Checklist -> `TodoWrite`.
  - Grounding, Arena outputs, Plan, and Walkthrough -> `.jstack/scratch/` and `.jstack/implementation_plan.md` / `.jstack/walkthrough.md`, written with `Write`.
  - Skill files load from `~/.cursor/skills-cursor/`.
- **Antigravity (other host, not this VM):**
  - `Task` -> `invoke_subagent` (`TypeName: "poteto-agent"`, `"self"`, or `"research"`; `Model: "pro"`, `"inherit"`, or `"flash"`).
  - `AskQuestion` -> `ask_question`.
  - Todolist -> `update_steps`.
  - Arena candidate outputs -> `<Artifact Directory>/scratch/arena-newproject/candidate-<n>.md` (or `Workspace: "branch"` for code prototypes).
  - Plan & Walkthrough -> `<Artifact Directory>/implementation_plan.md` and `<Artifact Directory>/walkthrough.md`.
