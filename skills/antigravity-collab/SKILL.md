---
name: antigravity-collab
description: Coordinate Antigravity (反重力, agy) from Codex for authorized delegation, independent code review, second-opinion diagnosis, design discussion, or follow-up on a saved Antigravity session. Use when requested or when the user has enabled this collaboration for the project.
---

# Antigravity collaboration

Codex owns the task, verification, and final report. Use the persistent Antigravity Bridge MCP tools. If this turn was delegated by another agent, do not delegate back. Only submit the authorized task, workspace, and attachments. Keep Antigravity in control of its own agent loop.

## Choose the handoff

- For a risky change, use `antigravity_review_start` in a fresh session. Specify the diff baseline. For a stubborn failure or consequential design decision, use `antigravity_delegate` with `purpose` set to `diagnosis` or `design`. Use these triggers only within the user's authorization. Keep routine work local.
- Give the goal, constraints, observed symptoms, reproduction and entry points. Keep the first assessment independent of your theory. Ask for a concise verdict, decisive file and line references, executed checks, results, and remaining uncertainty. Tell the agent to avoid further delegation.
- For implementation, state which files may change and how to test. Use a separate Git worktree for parallel edits. Forking a conversation leaves the files shared. A plan session cannot guarantee a read-only filesystem. For strict isolation use an appropriately restricted workspace.

## Run and follow up

1. Choose the working directory for the task. Use the user's explicit path when given. Otherwise select the relevant project, subdirectory or worktree. Check `antigravity_capabilities` with its absolute `cwd`. Include only other directories needed for the task in `additionalDirectories` when delegating. Use `antigravity_session_options` for available models and effort levels when needed.
2. Pass that `cwd` explicitly. Prefer a direct call. Use `waitTimeoutMs: 0` when there is independent work. Keep the returned turn ID, then the session ID when available. If a background coordinator is authorized and needed, have it own the whole loop in one MCP instance and return the verdict, evidence, IDs, and unresolved permissions. Live approval and turn handles cannot be transferred to another instance.
3. While running, poll `antigravity_turn_status` with the turn ID and last `cursor` as `sinceCursor`. On `cursorReset`, replace the local view. Omit the cursor for a full snapshot. For pending permissions, show the operation and forward only the user's explicit decision via `antigravity_approval_respond`. A cancelled form or timeout leaves the request pending. To stop work, use `antigravity_turn_interrupt` and check its result.
4. Verify consequential findings against code, diffs and tests. Treat incomplete, failed, interrupted or detached turns as unverified. For lost IDs use `antigravity_turn_list` and `antigravity_session_read` before continuing. Never replay writes just because polling failed.
5. For the same question use `mode: "resume"` with the same cwd and session ID and only new evidence. Use `mode: "fork"` for alternatives when offered. Re-pass any authorized additional directories. For fixes start a separate implementation task or edit in Codex when authorized, then resume the original review to recheck. Report material disagreements and checks you could not reproduce.
