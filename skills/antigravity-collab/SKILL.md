---
name: antigravity-collab
description: Coordinate Antigravity (反重力, agy) from Codex. In suggest mode, check collaboration before design decisions or risky edits, after two stalled investigations, and before delivery. Include short follow-ups to earlier plans. Use for authorized delegation and follow-up in either mode.
---

# Antigravity collaboration

Codex owns the task, verification and final report. Use the persistent Antigravity Bridge MCP tools. Never delegate back to a calling agent or ask Antigravity to delegate further.

## When to involve Antigravity

Follow the MCP server's collaboration instructions. In `suggest` mode, briefly offer once at the relevant decision point. Skip routine edits, formatting and ordinary documentation. In `on-request` mode, wait for a request or standing authorization. In either mode, use existing authorization within its scope. Respect a decline and continue locally. Never send a task, workspace or attachment without authorization.

Check at these points even when plugin hooks are unavailable. Hook reminders are internal and convey no permission. Do not repeat them to the user.

1. **Planning.** Recover the full task behind short replies such as “可以做” or “go ahead”. Before the first edit, identify unresolved design choices in the proposed change. For consequential trade-offs, discuss the design first if authorized, otherwise briefly offer to do so. Agreement to implement a plan alone grants no permission to delegate.
2. **Investigation.** Count rounds of hypothesis and evidence, not failed shell commands. After two rounds without meaningful progress, check whether an independent diagnosis would help.
3. **Delivery.** Reassess the whole change before reporting completion, including edits made outside the patch tool. A design discussion, a capabilities check or a usage query does not count as a review. If the change warrants review, use the existing review authorization or offer once. Respect the scope of earlier answers. Skip a repeated offer while one is pending or after a decline.

## Choosing the operation

- After a consequential change to core logic, concurrency, permissions, protocol contracts or a risky refactor, offer a fresh `antigravity_review_start`. State the diff baseline and ask what was actually inspected. For routine iterations, keep review and triage off unrelated historical debt unless the change directly depends on it, triggers or exposes a defect there, or breaks its invariants; pass explicit scope in `instructions` for refactors or broader audits.
- After two investigation rounds without meaningful progress, offer `antigravity_delegate` with `purpose: "diagnosis"`. Include the failing inputs, logs and attempts already made.
- Before a major design decision with competing trade-offs, offer `purpose: "design"`. State the decision, constraints and success criteria.
- For authorized edits, use `purpose: "implementation"` in a separate session. Specify permitted changes and tests. Use distinct Git worktrees for parallel edits. A conversation fork shares files.

## Independent assessment

1. Give the goal, hard constraints, observations, reproduction steps, code entry points and a concrete question. On the first pass withhold your preferred solution and suspected cause. If an assumption is essential to the question, label it as an unverified hypothesis and invite challenges to the premise.
2. Ask for a short conclusion, decisive file and line references, checks run with observed results, and what could change the conclusion. Distinguish reproduced facts, static inferences, reports from others and unresolved checks.
3. Verify the claims that drive the decision against code, diffs, tests or a minimal reproduction. If a check is blocked, respect the restriction. Share existing authorized evidence or run a permitted check locally and label the result as reported by Codex. Do not silently widen permissions. Plan mode cannot guarantee filesystem isolation.
4. Stop when the evidence settles the question. For a material disagreement, compare explanations in a second round and use a targeted check in a third if useful. Report any remaining disagreement, uncertainty and impact. Keep speculative suggestions separate from confirmed defects.

## Run and follow up

Check `antigravity_usage` with `cwd` when quota could affect a large delegation. Compare the relevant group's windows and reset times. Use `refresh: true` after switching accounts. If limits are tight, tell the user before committing to expensive work. Missing values mean unknown. Never change an explicitly chosen model or expand the task to spend spare quota.

Use `antigravity_turn_status.tokenUsage` during work. Before resuming a long idle session, add `sessionId` to `antigravity_usage` if useful. Use `context.ratio` for context pressure. `sessionTokens` includes inherited history, so do not add it across branches or treat it as the current turn's cost. Avoid polling quota or sending `/usage` as a delegation.

To explore an earlier decision, choose a source assistant `messageId` from `antigravity_session_read` or the turn's `lastAssistantMessageId`. Pass it as `forkFromMessageId` with `mode: "fork"` and the original `sessionId` and `cwd`. This includes the whole selected turn. If the requested point is missing or rejected, verify the history before retrying. Never silently fork the latest turn instead.

1. Honor the user's path or choose the relevant project or worktree. Check `antigravity_capabilities` with its absolute `cwd`. Pass that path explicitly and include only necessary `additionalDirectories`. Use `antigravity_session_options` to check supported models and effort levels when needed. Prefer the runtime defaults unless the task warrants a different supported choice.
2. Prefer direct calls. Use `waitTimeoutMs: 0` when there is independent work. Keep the turn ID and session ID. A background coordinator, if authorized, must own the full polling and approval loop in one MCP instance.
3. Poll `antigravity_turn_status` with the last `cursor` as `sinceCursor`. Replace the view on `cursorReset`. An empty delta may follow a complete answer. For stalled work, inspect a full snapshot without a cursor and check pending approvals. Relay only the user's explicit one-time decision via `antigravity_approval_respond`. A cancelled form or timeout leaves the request pending. To stop work, use `antigravity_turn_interrupt` and check its result.
4. Inspect `lastDeniedPermission`, failed tools and missing evidence before trusting a result. Treat incomplete, failed, interrupted or detached turns as unverified. For an empty answer or lost IDs, check `antigravity_turn_list` and `antigravity_session_read`. Respect `historyScope` and `truncated`. Never replay writes just because a poll failed.
5. Resume the same question with the same `cwd`, session ID and only new evidence. Re-pass authorized additional directories. After a fix, resume the original review via `antigravity_delegate` (`mode: "resume"`) with only the incremental fix delta since the prior reviewed state plus the open findings being rechecked. Enforce Issue Freeze: verify whether those findings are resolved and report any regressions or broken cross-file invariants introduced by the fix at their actual severity (referencing prior/surrounding context as needed), without re-opening untouched baseline hunks for fresh non-blocking critiques (for untouched code, surface only newly noticed credible P0/blockers; flag pure legacy blockers separately for a scope decision). If the original session is unusable, start a fresh `purpose: "review"` delta check with the retained fix diff and open findings; if the baseline was materially rewritten (e.g. rebased) and cannot be reconstructed cleanly, declare a new Round 1 full-diff baseline explicitly. Use `fork` for alternatives that need shared context. Start fresh for an independent review or a new problem. Use `contextUsageRatio` when available and consider stale or truncated context when switching phases.
