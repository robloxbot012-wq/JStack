---
name: newproject
description: Orchestrated new-project workflow for /newproject. Runs /poteto-mode first, then /grill-me, then /arena and native /plan simultaneously so Arena shapes the final implementation plan. Only activate when the user explicitly invokes /newproject.
---

# New Project Workflow (`/newproject`)

Chains `/poteto-mode` → `/grill-me` → (`/arena` ‖ native `/plan`) in strict order so
that Poteto mode governs the whole run, Grill-Me nails down requirements, and
Arena runs concurrently with Plan research to directly shape the final
Implementation Plan using **Cursor's native Plan Mode** (or Antigravity's plan artifact).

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
        ▼  (Synchronize: Arena synthesis feeds directly into native Plan)
   Emit final plan via Cursor native Plan Mode (`CreatePlan`) / Antigravity `implementation_plan.md` → STOP for approval
        │
        ▼
4. Execute & Verify ──► Only after explicit user approval → verify real artifact
```

**Hard rules:**
- Never skip or reorder stages.
- Never modify project files or run modifying commands before explicit user
  approval of the plan (clicking **Build / Approve** in Cursor's native Plan UI or approving `implementation_plan.md`).
- Never finalize the plan before Arena's synthesis completes.
- **In Cursor, always integrate with Cursor's native `/plan` mode (`SwitchMode` → `plan` + `CreatePlan`)** rather than creating a separate custom markdown plan file that bypasses Cursor's Plan UI.

---

## Stage 1: Activate `/poteto-mode` (First)

1. Read `../poteto-mode/SKILL.md` (sibling inside JStack / JStack-Skills) in full before doing anything else. (Fallback locations: `~/.cursor/skills/poteto-mode/SKILL.md`, `~/.cursor/plugins/local/jstack-skills/skills/poteto-mode/SKILL.md`, `~/.cursor/plugins/local/jstack/skills/poteto-mode/SKILL.md`, or `~/.gemini/config/plugins/`.)
2. Adopt Poteto mode for the entire `/newproject` session: its Non-negotiables,
   Principles (read each leaf `principle-*` skill you apply before citing it),
   Autonomy rules, Subagents kickoff rule, and concise writing style.
3. Open a progress checklist using **`TodoWrite`** in Cursor (or `update_steps` in Antigravity):
   - `Activate Poteto mode` (`in_progress`)
   - `Run Grill-Me design interview` (`pending`)
   - `Run Arena and Plan research simultaneously` (`pending`)
   - `Synthesize Arena into native Plan` (`pending`)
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
- **Ask questions one at a time** using Cursor's native **`AskQuestion`** tool (Antigravity: `ask_question`).
- **Mandatory Dual Output (`/bro` + Full Technical) INSIDE `AskQuestion`:**
  Put **both versions inside the question AND inside every option**:
  - Question: `Plain (/bro): <everyday human language, zero jargon>\n\nTechnical: <exact technical question>`
  - Every option: `(Recommended) Plain (/bro): <jargon-free explanation> — Technical: <exact technical terms>`
- Put your recommended choice first, prefixed with `(Recommended)`, applying
  Poteto mode candor (push back on unnecessary complexity; name tradeoffs).
- If a question can be answered by inspecting the current workspace/codebase,
  inspect the codebase instead of asking the user.

### Stage 2 Exit Gate — Shared Grounding Contract

Once all branches are resolved, write a concise grounding contract to a scratch path outside tracked project files:
- **Cursor (Local, Ubuntu, Cloud):** `/tmp/jstack-newproject/grounding.md` (or OS temp dir `os.tmpdir()/jstack-newproject/grounding.md`) so the repo stays clean.
- **Antigravity:** `<Artifact Directory>/scratch/newproject-grounding.md`.

Include:
- Goal, users, and non-goals
- Confirmed decisions across all design-tree branches
- Core data shapes and invariants
- Chosen stack, tooling, and constraints
- Concrete verification / acceptance criteria

Both `/arena` and native `/plan` consume this exact file as their shared contract.

---

## Stage 3: Run `/arena` and Native `/plan` Simultaneously

Mark `Run Grill-Me design interview` done and
`Run Arena and Plan research simultaneously` in progress.

Immediately launch **both** tracks in parallel so Arena directly influences the
native Plan.

### 3.0 Load Arena

Read `../arena/SKILL.md` (sibling inside JStack / JStack-Skills) in full.

### Track A — `/arena` (Parallel Competing Proposals)

1. **Phase A (Frame):**
   - State the design artifact every candidate must produce from the shared grounding contract (system architecture, core data shapes & module boundaries, file layout, implementation sequence, tradeoffs, and verification plan).
   - Derive 3–6 concrete, gradeable rubric criteria for this project (kept for judging; candidates see only the grounding contract and task).
   - Assign isolated output paths under the temp/scratch directory (`candidate-1.md`, `candidate-2.md`, `candidate-3.md`, or separate git worktrees if prototyping runnable code).
2. **Phase B (Fan out — same turn):**
   - **Cursor:** Spawn all N parallel subagents (default 3) in one message via **`Task`** with `subagent_type: "poteto-agent"` and `run_in_background: true`, picking models from `arena runners` in `~/.cursor/rules/pstack-models.mdc` (default `claude-fable-5-2-high`, `claude-opus-5-5-high-fast`, `gemini-4-neon-xhigh`).
   - **Antigravity:** Launch N parallel subagents via `invoke_subagent` (`TypeName: "poteto-agent"` when available, otherwise `"self"`).
   - **Mandatory line 1 of every subagent prompt:**
     `Read <abs-path-to-poteto-mode-dir>/worker.md before anything else.`
     Include the absolute path to `poteto-mode/SKILL.md`, the grounding contract path, and the candidate's dedicated output path.
   - Require each candidate to output its full design proposal plus a short rationale naming alternatives considered and rejected.

### Track B — Native `/plan` (Concurrent Research & Plan Skeleton)

**While Arena candidates run in the background**, do NOT sit idle — run `/plan`'s
research and drafting track concurrently:

1. Thoroughly inspect the workspace (existing files, git status, package manifests, build/test tooling, environment, and relevant docs/APIs).
2. Give brief verbal updates on research findings as you go.
3. Draft the non-contested scaffolding of the plan (Goal Description, Constraints & Grounding, Workspace/Environment Baseline, and Verification harness baseline) in working notes, keeping architectural choices and Proposed Changes open for Arena's verdict.

> **Synchronization Gate:** Do **not** call Cursor's `CreatePlan` (or write `implementation_plan.md` with `RequestFeedback: true`) until Track A completes synthesis.

### Convergence — Arena Feeds Directly into Native `/plan`

Mark `Run Arena and Plan research simultaneously` done and
`Synthesize Arena into native Plan` in progress.

Once all Arena candidates complete (proceed with N-1 and note any dropout):

1. **Arena Phase C (Cross-judge):** Spawn one read-only judge subagent (`Task` with `readonly: true` in Cursor using `arena cross-judge pool` from `~/.cursor/rules/pstack-models.mdc`; `invoke_subagent` `TypeName: "research"` in Antigravity) to score each candidate by path label against every rubric criterion and recommend a base.
2. **Arena Phase D (Pick a base):** Read every candidate end to end, score criterion by criterion against the rubric, compare with the cross-judge, and pick the base a future maintainer can extend most cleanly without breaking invariants.
3. **Arena Phase E (Graft):** Walk each losing candidate once more for the 1–2 strongest ideas worth porting. Fold grafts into the chosen base coherently from first principles (do not paste mechanically). Note consensus if candidates converged; if they wildly diverged due to under-specification, clarify the missing branch with the user via `AskQuestion` before locking the plan.
4. **Emit the Final Plan using the Host's Native Plan Flow:**
   - **Cursor (Native `/plan` integration):**
     - If not already in Plan Mode and `SwitchMode` is available, switch to **`plan`** mode (or invoke Cursor's native **`CreatePlan`** tool directly).
     - Pass the complete plan body to **`CreatePlan`** so Cursor renders its native interactive Plan card, saves `.cursor/plans/<slug>.plan.md`, and presents the native **Build / Approve** button to the user.
     - *(Only if `CreatePlan` is unavailable in the current Cursor surface, write `.cursor/plans/<slug>.plan.md` and present the concise approval prompt.)*
   - **Antigravity:**
     - Use `write_file` to `<Artifact Directory>/implementation_plan.md` with `ArtifactMetadata: { UserFacing: true, RequestFeedback: true, Summary: "..." }`.
   - **Mandatory Dual Output (`/bro` + Full Technical) inside the Plan:**
     - `## Plain Version (/bro — No Jargon)` as the **first** section at the very top: explain what we're building, the key choices made, and what changes in plain human language with zero technical jargon.
     - `## Full Technical Plan` underneath containing:
       - `### Goal Description`
       - `### User Review Required` (breaking decisions, tradeoffs, alerts)
       - `### Open Questions` (only if any remain)
       - `### Arena Synthesis & Architectural Decisions` (rubric, scoring summary, winning base + why, cross-judge verdict, each graft + source candidate, rejected alternatives + why, convergence/dropouts)
       - `### Proposed Changes` (built from winning base + grafts; grouped by component with `[NEW]`, `[MODIFY]`, `[DELETE]`, explicit interfaces, data shapes, and mermaid diagram where helpful)
       - `### Verification Plan` (`#### Automated Tests` with exact commands and `#### Manual Verification` with real-artifact checks)
5. Do **not** re-summarize the entire plan in chat after submitting it. Point the user to the native Plan card / artifact and highlight only key decisions or open questions.
6. **STOP** and wait for explicit user approval (clicking **Build** in Cursor Plan Mode or approving in chat) before editing project files or running modifying commands.

---

## Stage 4: Post-Approval Execution & Verification

Only after the user explicitly approves the plan:

1. Mark `Synthesize Arena into native Plan` done and
   `Execute and verify after approval` in progress.
2. Execute the approved plan under Poteto mode discipline (and active workspace rules such as `local-aide` when its MCP is connected, plus `auto-graphify` when present).
3. Verify against the real artifact (Arena Phase F + Poteto mode **Prove It Works** + Plan Verification Plan). If verification exposes a design flaw the arena missed, fix the root cause instead of papering over it.
4. Document verification evidence:
   - **Cursor Cloud Mode:** Follow Cursor's built-in `walkthrough-artifacts` skill when UI/visual demos apply, and include a concise verification summary in chat.
   - **Cursor Local / Ubuntu:** Report a concise verification summary with exact commands and pass/fail evidence in chat.
   - **Antigravity:** Create `<Artifact Directory>/walkthrough.md` (`UserFacing: true`, `RequestFeedback: false`).
5. Mark all checklist items done in `TodoWrite` (Cursor) / `update_steps` (Antigravity).

---

## Dual-Host Tool Mapping (Cursor Native ↔ Antigravity)

| Capability | Cursor (Local, Ubuntu, Cloud) | Antigravity |
|---|---|---|
| **Plan Mode (`/plan`)** | Native Plan Mode (`SwitchMode` → `plan` + `CreatePlan` → `.cursor/plans/*.plan.md`) | `<Artifact Directory>/implementation_plan.md` (`RequestFeedback: true`) |
| **User Interview (`/grill-me`)** | `AskQuestion` | `ask_question` |
| **Parallel Subagents (`/arena`)** | `Task` (`subagent_type: "poteto-agent"`, `run_in_background: true`) | `invoke_subagent` (`TypeName: "poteto-agent"` / `"self"`) |
| **Cross-Judge** | `Task` (`readonly: true`, cross-vendor model from `pstack-models.mdc`) | `invoke_subagent` (`TypeName: "research"`) |
| **Progress Checklist** | `TodoWrite` | `update_steps` |
| **Scratch / Grounding** | OS temp dir (`/tmp/jstack-newproject/`) | `<Artifact Directory>/scratch/` |
| **Verification Proof** | Native `walkthrough-artifacts` (Cloud) / concise evidence summary | `<Artifact Directory>/walkthrough.md` |
