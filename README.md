# Antigravity Bridge

**English** · [简体中文](README.zh-CN.md)

> Primarily working in Antigravity and want to call your local Codex instead? See the companion project **[Codex App Bridge](https://github.com/JLA97/codex-bridge)**.

**Send this prompt to your coding agent**

```text
Install Antigravity Bridge in Codex so I can delegate tasks to Antigravity.
Check for Node.js 20+, the Codex CLI and Antigravity CLI 1.5.31+ (agy --version).
Run these commands and confirm the plugin is enabled.
Skip the first command if the marketplace is already registered.

codex plugin marketplace add JLA97/antigravity-bridge
codex plugin add antigravity-bridge@antigravity-bridge
codex plugin list --marketplace antigravity-bridge
```

Run `agy` to sign in to Antigravity. To enable local reminders, review and trust this plugin’s `UserPromptSubmit` and `PostToolUse` hooks in Codex Settings → Hooks or the CLI’s `/hooks`. Then open a new Codex session and try this prompt.

> Ask Antigravity to review my uncommitted changes independently. Verify each finding yourself and report only issues you can reproduce, with file names and line numbers.

## Use cases

The plugin includes collaboration guidance without requiring a separate `AGENTS.md`. By default, it prompts Codex to suggest collaboration before a major design decision, after two rounds of troubleshooting without progress, or once a high-risk change is ready for review. Delegation requires your authorization. Set `collaboration` to `on-request` to turn off suggestions.

Codex is instructed to group related patches into one review, continue independent work while waiting, and verify the result before making the affected decision or delivering the change. When a poll times out, the task keeps running.

- **Recheck a fix** in the original Antigravity review session by sending only the incremental fix diff since the prior review after Codex updates the patch.
- **Explore a different approach** by forking after a specific assistant reply. The branch excludes later turns and shares the working directory.
- **Check remaining quota** before a large review, or inspect an idle session’s context and cumulative tokens before resuming it.
- **Investigate a flaky test** by giving Antigravity the logs and reproduction steps, then comparing its diagnosis with Codex’s.
- **Work in parallel** by having Antigravity write regression tests in a separate Git worktree while Codex fixes the bug.

## Architecture

```text
Codex ←─ MCP ─→ Antigravity Bridge ←─ ACP ─→ agy acp --sandbox
```

Codex sends the task and working directory to the bridge’s local Node.js MCP server. You can specify a project path or let Codex choose one. No directory allowlist is required.

The bridge starts a separate Antigravity CLI process for each turn. It uses the Agent Client Protocol (ACP) to relay progress, permission requests, and results back to Codex. For reviews and advice, Codex requests an independent assessment and checks the evidence before reporting back.

[Configuration and tools (Chinese)](docs/reference.md)

## Companion project

- **[Codex App Bridge](https://github.com/JLA97/codex-bridge)** — the reverse bridge for calling your local Codex from Google Antigravity (`Antigravity → Codex`). Use either bridge based on your primary workspace, or install both for bidirectional cross-model reviews and independent diagnosis.

## Acknowledgements

Thanks to the [LINUX DO](https://linux.do/) community for sharing the ways you work with multiple coding agents. Your examples helped shape this project.
