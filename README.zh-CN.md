# Antigravity Bridge

[English](README.md) · **简体中文**

> 主战场在 Antigravity、想在 Antigravity 里调用本机 Codex？请看反向姐妹项目 **[Codex App Bridge](https://github.com/JLA97/codex-bridge)**。

**把这段话发给你的 Agent**

```text
请在 Codex 里安装 Antigravity Bridge，让 Codex 能把任务交给本机的 Antigravity。
先检查 Node.js 20+ 和 Codex CLI，再运行 agy --version 确认 Antigravity CLI 为 1.5.31 或更高版本。
用下面的命令安装并确认插件已启用。已添加插件源时跳过第一条。

codex plugin marketplace add JLA97/antigravity-bridge
codex plugin add antigravity-bridge@antigravity-bridge
codex plugin list --marketplace antigravity-bridge
```

首次使用时，运行 `agy` 登录 Antigravity。要启用本地协作提醒，请在 Codex 桌面端「设置 → Hooks」或 CLI 的 `/hooks` 中检查并信任本插件的 `UserPromptSubmit` 和 `PostToolUse`。然后新开一个 Codex 会话，试试这样说。

> 请 Antigravity 独立审查当前未提交的改动。你再逐条核实，只报告能复现的问题，附上文件名和行号。

## 使用场景

插件自带协作指令，无需另写 `AGENTS.md`。默认情况下，Codex 会在重大设计决策前、连续两轮排查无进展时，或高风险改动完成后提议协作。获得你的授权后才会委托。将 `collaboration` 设为 `on-request` 可以关闭主动提议。

同一改动的多个补丁合并审查。插件提示 Codex 在等待期间继续独立工作，拿到结果并核实后再作相关决定或交付。一次查询超时只结束本次等待，任务仍会继续。

- Codex 修复问题后，请 Antigravity 回到原来的审查会话，**仅针对修复增量复查是否有效且无新回归**。
- **从指定回复分叉**，沿用首轮审查结论尝试另一种方案。分支不带后续讨论，仍共享工作目录。
- 大型审查前**查看账户剩余额度**，续接长会话前查看上下文占用和累计 token。
- 测试偶尔失败时，把日志和复现步骤交给 Antigravity **独立排查**，再对照 Codex 的诊断结果。
- 需要**并行开发**时，让 Antigravity 在独立的 Git worktree 里补回归测试，同时由 Codex 修复缺陷。

## 基本架构

```text
Codex ←─ MCP ─→ Antigravity Bridge ←─ ACP ─→ agy acp --sandbox
```

Codex 通过 MCP 把任务和工作目录传给本机的 Node.js 桥接服务。工作目录可以由 Codex 选择，也可以由你直接指定，无需配置白名单。

桥接服务为每轮任务单独启动一个 Antigravity CLI 进程，通过 Agent Client Protocol（ACP）把进度、权限请求和执行结果传回 Codex。审查和咨询时，Codex 会先请反重力独立判断，再核实关键证据。

[配置与工具参考](docs/reference.md)

## 姐妹项目

- **[Codex App Bridge](https://github.com/JLA97/codex-bridge)** — 反向桥接插件，用于在 Google Antigravity 中调用本机 Codex（`Antigravity → Codex`）。可按主开发环境任选其一，或两边同时安装，实现 Codex ↔ Antigravity 的双向跨模型独立 Review 与疑难排查。

## 致谢

感谢 [LINUX DO](https://linux.do/) 社区的朋友们分享多 Agent 协作的实践经验，给了这个项目很多启发。
