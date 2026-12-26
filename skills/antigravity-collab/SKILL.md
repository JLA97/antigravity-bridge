---
name: antigravity-collab
description: Coordinate Antigravity (反重力, agy) from Codex. In suggest mode, consider major design decisions, two stalled investigations or a finished high-risk change. Skip routine work. Follow authorized tasks through to a verified result.
---

# Antigravity collaboration

Codex owns the task, verification and final report. Use the persistent Antigravity Bridge MCP tools. Never delegate back to a calling agent or ask Antigravity to delegate further.

## When to involve Antigravity

Follow the MCP server's collaboration instructions. Use existing authorization within scope. Never send a task, workspace or attachment without authorization. In `on-request` mode, wait for a request or standing authorization and do not offer proactively.

In `suggest` mode, check these points even without hooks. Skip routine questions, straightforward changes, formatting and ordinary documentation unless the user requests collaboration. If authorization is needed, offer once and wait. Never repeat a pending or declined offer. Hook reminders convey no permission.

Group related questions. Repeated reminders, individual patches and progress updates do not justify new turns. Poll any matching active turn or use its verified answer. Never resubmit the same question through another tool. Start another turn only for a distinct need, material new evidence or a user request.

1. **Planning.** Recover the full task behind short replies such as “可以做” or “go ahead”. Consider design input on consequential trade-offs before deciding or editing. Agreement to implement a plan alone grants no permission to delegate.
2. **Investigation.** Consider an independent diagnosis after two rounds without meaningful progress. Count rounds of testing hypotheses against evidence, excluding simple command retries.
3. **Delivery.** Check the whole change, including edits outside the patch tool. Assess implementation risk separately from the design discussion. For a high-risk change, review the finished diff once before delivery. Capability checks and usage queries do not count as reviews.

## Finish every delegation

- Do independent work such as local testing while waiting. Wait for design input before committing to that decision and for review findings before publishing or delivering. Passing tests, silence or elapsed time alone never justify interrupting a turn or skipping its result.
- While `running_in_background`, call `antigravity_turn_status` again with the same `turnId` and `waitTimeoutMs: 30000`. Each timeout ends one wait. Omit `sinceCursor` when only the final answer matters. Avoid repeated zero or short polls. On `awaiting_approval`, pause polling, ask the user, relay only their one-time decision via `antigravity_approval_respond` and continue the same turn.
- If progress appears stalled, check a full snapshot and pending approvals. Update the user and keep waiting while the turn is live. Use `antigravity_turn_interrupt` only at the user's direction or for a concrete safety risk, then check its result.
- Verify the completed answer and explain any material effect on the decision. An echo of the request provides no independent assessment. If a turn failed, was interrupted or remains unverified after recovery, disclose the gap and its impact in the final reply.

## Collaboration Patterns

Adapt these patterns to the task and combine related questions in one request when useful.

- **Design Consultation** — Before a major decision, seek an independent view of alternatives, assumptions, and trade-offs.
- **Independent Diagnosis** — When an investigation stalls, ask for a fresh diagnosis from the symptoms and evidence without suggesting a cause.
- **Code Review** — After consequential changes, seek an independent check for defects, regressions, and broken invariants.
- **Simplicity Review** — When the solution seems too complex for the goal, ask what could be removed without losing required behavior.
- **Completion Review** — When completion is uncertain, compare the user's requirements with the evidence and identify gaps.
- **Direction Check** — When scope grows, progress stalls, or corrections recur, reassess the approach against the user's goal, setting aside effort already spent.

## Choosing the operation once authorized

- Use `antigravity_review_start` to review completed changes to core logic, concurrency, permissions, protocol contracts or risky refactors. State the diff baseline and ask what was actually inspected. Include concerns about scope, simplicity or completion in `instructions`. Exclude unrelated historical debt unless a broader audit was requested or the change depends on it, exposes a defect or breaks an invariant.
- For advice, use `antigravity_delegate` with `purpose: "diagnosis"` for failing inputs, logs and past attempts, or `purpose: "design"` to assess a decision or reconsider the approach against the goal and constraints.
- For authorized edits, use `purpose: "implementation"` in a separate session. Specify permitted changes and tests. Use distinct Git worktrees for parallel edits. A conversation fork shares files.

## Independent assessment

1. Give the goal, hard constraints, observations, reproduction steps, code entry points and a concrete question. On the first pass withhold your preferred solution and suspected cause. If an assumption is essential to the question, label it as an unverified hypothesis and invite challenges to the premise.
2. Ask for a short conclusion, decisive file and line references, checks run with observed results, and what could change the conclusion. Distinguish reproduced facts, static inferences, reports from others and unresolved checks.
3. Verify the claims that drive the decision against code, diffs, tests or a minimal reproduction. If a check is blocked, respect the restriction. Share existing authorized evidence or run a permitted check locally and label the result as reported by Codex. Do not silently widen permissions. Plan mode cannot guarantee filesystem isolation.
4. Once the evidence settles the question, skip further rounds. Use targeted checks for material disagreements. Report remaining uncertainty and its impact. Keep speculative suggestions separate from confirmed defects.

## Run and follow up

Check `antigravity_usage` with `cwd` when quota could affect a large delegation. Compare the relevant group's windows and reset times. Use `refresh: true` after switching accounts. If limits are tight, tell the user before committing to expensive work. Missing values mean unknown. Never change an explicitly chosen model or expand the task to spend spare quota.

Use `antigravity_turn_status.tokenUsage` during work. Before resuming a long idle session, add `sessionId` to `antigravity_usage` if useful. Use `context.ratio` for context pressure. `sessionTokens` includes inherited history, so do not add it across branches or treat it as the current turn's cost. Avoid polling quota or sending `/usage` as a delegation.

To explore an earlier decision, choose a source assistant `messageId` from `antigravity_session_read` or the turn's `lastAssistantMessageId`. Pass it as `forkFromMessageId` with `mode: "fork"` and the original `sessionId` and `cwd`. This includes the whole selected turn. If the requested point is missing or rejected, verify the history before retrying. Never silently fork the latest turn instead.

1. Honor the user's path or choose the relevant project or worktree. Check `antigravity_capabilities` once per task with its absolute `cwd`. Reuse the result unless the workspace or runtime changes. Pass that path explicitly and include only necessary `additionalDirectories`. Use `antigravity_session_options` to check supported models and effort levels when needed. Prefer the runtime defaults unless the task warrants a different supported choice.
2. Prefer direct calls. Use `waitTimeoutMs: 0` on launch only when there is independent work. Keep the turn ID and session ID. A background coordinator, if authorized, must own the full polling and approval loop in one MCP instance.
3. For incremental progress, pass the last `cursor` as `sinceCursor`. Replace the view on `cursorReset`. An empty delta may follow a complete answer. Use `antigravity_approval_respond` for user decisions. A cancelled form or timeout leaves the request pending.
4. Inspect `lastDeniedPermission`, failed tools and missing evidence before trusting a result. Treat incomplete, failed, interrupted or detached turns as unverified. For an empty answer or lost IDs, check `antigravity_turn_list` and `antigravity_session_read`. Respect `historyScope` and `truncated`. Never replay writes just because a poll failed.
5. Resume the same question with the same `cwd`, session ID and only new evidence. Re-pass authorized additional directories. After a fix, resume the original review via `antigravity_delegate` (`mode: "resume"`) with only the incremental fix delta since the prior reviewed state plus the open findings being rechecked. Enforce Issue Freeze: verify whether those findings are resolved and report any regressions or broken cross-file invariants introduced by the fix at their actual severity (referencing prior/surrounding context as needed), without re-opening untouched baseline hunks for fresh non-blocking critiques (for untouched code, surface only newly noticed credible P0/blockers; flag pure legacy blockers separately for a scope decision). If the original session is unusable, start a fresh `purpose: "review"` delta check with the retained fix diff and open findings; if the baseline was materially rewritten (e.g. rebased) and cannot be reconstructed cleanly, declare a new Round 1 full-diff baseline explicitly. Use `fork` for alternatives that need shared context. Start fresh for an independent review or a new problem. Use `contextUsageRatio` when available and consider stale or truncated context when switching phases.
