---
name: antigravity-collab
description: Coordinate Antigravity (反重力, agy) from Codex. In suggest mode, consider major design decisions, two stalled investigations or a finished high-risk change. Skip routine work. Follow authorized tasks through to a verified result.
---

# Antigravity collaboration

Codex owns the task, verification and final report. Use the persistent Antigravity Bridge MCP tools. Never delegate back to a calling agent or ask Antigravity to delegate further.

## When to involve Antigravity

Follow the MCP server's collaboration instructions. Use existing authorization within scope. Never send a task, workspace or attachment without authorization. In `on-request` mode, wait for a request or standing authorization and do not offer proactively.

In `suggest` mode, check the following points even without hooks. Read short follow-ups in context. Implementation consent alone does not authorize sharing. If a checkpoint calls for advice without existing approval, ask once whether to consult Antigravity and wait before deciding. Do not repeat pending or declined offers. Reminders grant no permission and never justify duplicate requests.

## Asking for advice

Before suggesting advice, identify the decision it could change. Try a quick decisive check first. Skip routine work and questions already settled by evidence unless the user asks. Having a preferred answer alone does not settle a consequential decision. Follow the authorization rules above.

- **Planning.** Seek input before deciding or editing when a trade-off is significant or hard to reverse.
- **Investigation.** After two rounds of testing hypotheses without progress, send the observations and what each test ruled out. Retrying a command does not count.
- **Delivery.** Get one independent review of the finished high-risk change, even after design advice. Include the baseline, intended behavior, affected invariants and gaps in verification. Group related patches.

Group related questions around the decision. Give the user's goal and ask a concrete question. Include hard constraints, observations (including contrary evidence), and relevant paths, reproduction steps or a diff baseline. Distinguish measured results from assumptions. Share only authorized material.

- **Independent assessment.** Start fresh. Withhold your preferred solution, suspected cause and prior debate on the first pass. Preserve the user's requirements and any options they ask to compare. If both an independent answer and a critique are requested, save the candidate for the follow-up.
- **Critical evaluation.** When a proposal, hypothesis or patch is itself under evaluation, include it explicitly. Identify it as a candidate. Ask which assumptions hold, where it could fail and whether a simpler approach meets the goal. Accept well-supported agreement.

Ask for a concise conclusion, decisive evidence (file and line or observed check), remaining uncertainty and what could change the answer. Wait for the answer and verify decisive claims before acting.

## Following up

- Use `new` for a fresh judgment, an independent review after design, or an unrelated question. If history is stale, carry forward only the goal, constraints, verified facts and open question.
- Use `resume` on the same idle conversation for clarification, a material disagreement, new evidence or a fix check. Send only the delta. After the independent answer, share your reasoning where it differs and ask what observation would distinguish the explanations.
- Use `fork` to explore an alternative that benefits from shared history. A fork inherits prior assumptions and shares the workspace.
- Poll active work and reuse verified answers. Never resend the same question through another tool. A blank reply or echo is unverified. Check the existing record first. Without a distinct question, missing evidence to supply or an explicit user request, report the gap and move on.
- Stop when the evidence settles the decision. If uncertainty remains, run the smallest useful check or report the trade-off. Do not pursue agreement for its own sake.

Keep the `sessionId`, original `cwd` and authorized additional directories for follow-ups. Use `turnId` to poll. Use `contextUsageRatio`, stale evidence and truncation as signals when deciding whether to start fresh.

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

For repository questions, include exact file paths or a short list of changed files so Antigravity can use built-in reads without shell discovery. If a check is blocked, respect the restriction. Supply the missing authorized evidence on `resume` and label checks run by Codex. Plan mode cannot guarantee filesystem isolation.

## Run and follow up

Check `antigravity_usage` with `cwd` when quota could affect a large delegation. Compare the relevant group's windows and reset times. Use `refresh: true` after switching accounts. If limits are tight, tell the user before committing to expensive work. Missing values mean unknown. Never change an explicitly chosen model or expand the task to spend spare quota.

Use `antigravity_turn_status.tokenUsage` during work. Before resuming a long idle session, add `sessionId` to `antigravity_usage` if useful. Use `context.ratio` for context pressure. `sessionTokens` includes inherited history, so do not add it across branches or treat it as the current turn's cost. Avoid polling quota or sending `/usage` as a delegation.

To explore an earlier decision, choose a source assistant `messageId` from `antigravity_session_read` or the turn's `lastAssistantMessageId`. Pass it as `forkFromMessageId` with `mode: "fork"` and the original `sessionId` and `cwd`. This includes the whole selected turn. If the requested point is missing or rejected, verify the history before retrying. Never silently fork the latest turn instead.

1. Honor the user's path or choose the relevant project or worktree. Check `antigravity_capabilities` once per task with its absolute `cwd`. Reuse the result unless the workspace or runtime changes. Pass that path explicitly and include only necessary `additionalDirectories`. Use `antigravity_session_options` to check supported models and effort levels when needed. Prefer the runtime defaults unless the task warrants a different supported choice.
2. Prefer direct calls. Use `waitTimeoutMs: 0` on launch only when there is independent work. Keep the turn ID and session ID. A background coordinator, if authorized, must own the full polling and approval loop in one MCP instance.
3. For incremental progress, pass the last `cursor` as `sinceCursor`. Replace the view on `cursorReset`. An empty delta may follow a complete answer. Use `antigravity_approval_respond` for user decisions. A cancelled form or timeout leaves the request pending.
4. Inspect `lastDeniedPermission`, failed tools and missing evidence before trusting a result. Treat incomplete, failed, interrupted or detached turns as unverified. For an empty answer or lost IDs, check `antigravity_turn_list` and `antigravity_session_read`. Respect `historyScope` and `truncated`. Never replay writes just because a poll failed.
5. After a fix, resume the original review via `antigravity_delegate`. Send only the fix delta since the last reviewed state, open findings and affected invariants. Apply Issue Freeze. Verify those findings and report regressions introduced by the fix at their actual severity. On untouched code, flag only credible blockers and separate unrelated legacy blockers for a scope decision. If the session is unusable, start a fresh `purpose: "review"` delta check. If the baseline changed materially and cannot be reconstructed, state the new full-diff baseline explicitly.
