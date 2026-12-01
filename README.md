# Antigravity Bridge

让本机 Codex 把一项任务交给 Google Antigravity，收回进度、权限请求和执行结果。Codex 插件自带本地 stdio MCP，通过官方 `agy acp --sandbox` 运行反重力。需要 Node.js 20+ 和带 ACP 的 Antigravity CLI，本机验证版本为 `1.5.20`。

## 从 GitHub 安装

1. 安装 Node.js 20+ 和官方 Antigravity CLI。运行 `agy`，用自己的账户登录。用 `agy acp --help` 检查 ACP 是否可用。
2. 将这个仓库加入 Codex 的插件源并安装插件。

```sh
codex plugin marketplace add JLA97/antigravity-bridge
codex plugin add antigravity-bridge@antigravity-bridge
```

3. 创建 `~/.config/antigravity-bridge/config.json`。把 `roots` 填成你允许反重力接手的项目的绝对路径。

```json
{
  "roots": ["/absolute/path/to/your-project"]
}
```

有多个项目时可列出多个根目录。若插件找不到 `agy`，可在同一个文件中设置 `"agy": "/absolute/path/to/agy"`。根目录由使用者在本机配置。插件在 `roots` 为空时会提供配置提示。更新配置后重启 Codex。

4. 在 Codex 中说「让反重力更新这个项目的测试文件」。插件默认使用反重力的 `auto` 模式。反重力要求权限时，Codex 会显示操作供你确认。选择允许一次后，插件才把同意传回反重力。 Codex 会话需要允许交互审批，例如 `approval_policy = "on-request"`。

## 手工接入 MCP

在源码目录开发或调试时，也可以直接配置 MCP。把 Node、桥接入口和允许委托的项目目录换成实际的绝对路径。每加一个 `--root` 就允许桥接接收该目录下的工作区和附加目录。

```toml
[mcp_servers.antigravity_bridge]
command = "/absolute/path/to/node"
args = [
  "/absolute/path/to/antigravity-bridge/bridge.mjs",
  "serve", "--root", "/absolute/path/to/your-project",
]
startup_timeout_sec = 20
tool_timeout_sec = 45

[mcp_servers.antigravity_bridge.tools.antigravity_approval_respond]
approval_mode = "prompt"
```

若 Codex 的启动环境找不到 `agy`，在 `args` 结尾追加 `"--agy", "/absolute/path/to/agy"`。也可以把同一配置放到受信任项目的 `.codex/config.toml`。保存后重启 Codex 或新开会话，查看 `/mcp` 工具列表。 [Codex MCP 配置](https://learn.chatgpt.com/docs/extend/mcp)

## 工具

| 工具 | 用法 |
| --- | --- |
| `antigravity_capabilities` | 检查本机 ACP、配置的工作区和可用的会话操作。 |
| `antigravity_session_list` | 按 `cwd` 分页列出已保存会话，可在每页按标题筛选。 |
| `antigravity_session_read` | 读取当前回合已收到的消息，或通过 ACP 加载并回放保存的会话。 |
| `antigravity_delegate` | 发送 `prompt`。默认新建会话。传 `mode: "resume"`、相同的 `cwd` 和 `sessionId` 可以继续。 |
| `antigravity_turn_status` | 使用 `turnId` 等待或查看状态、部分输出和工具调用。 |
| `antigravity_turn_interrupt` | 取消正在执行的回合，关闭该回合的待审批请求。 |
| `antigravity_pending_approvals` | 查看待审批操作和反重力允许的一次性选项。 |
| `antigravity_approval_respond` | 根据用户的决定允许一次或拒绝一次。 |
| `antigravity_review_start` | 以 Plan 模式委托审查未提交修改、基准分支、指定提交或自定义范围。 |

`cwd` 默认取第一个根目录。`antigravity_delegate` 可指定 `executionMode`、反重力提供的 `model` 和 `effort`，以及受同一工作区范围约束的 `additionalDirectories`。安装版的委托和续接默认使用 `auto`。反重力未提供 `auto` 时，插件回退到 `default`，并在回合状态的 `executionModeFallback` 中注明。回合状态的 `executionMode` 显示实际使用的模式。可以显式传入 `executionMode: "default"` 恢复逐项确认，或选择其他可用模式。手工接入 MCP 的默认模式为 `default`。

在 `auto` 模式下，反重力自动批准工作区编辑并默认在终端沙箱中执行命令。Antigravity CLI 1.5.14+ 的 `auto` 也会默认允许读取工作区外的文件。用户配置的允许、询问和拒绝规则优先。已保存会话需要匹配原始工作目录，附加目录在续接时重新传入。 [反重力执行模式](https://antigravity.google/docs/cli/modes)

一项长任务可以传 `waitTimeoutMs: 0` 立即拿到 `turnId`。用状态工具查看 `running_in_background` 或 `awaiting_approval`，等到 `completed`、`incomplete`、`failed` 或 `interrupted`。`sessionId` 可用于续接保存的会话。`turnId` 和审批 ID 属于当前 MCP 进程。每个回合结束后，桥接会通过 ACP 释放会话连接。

会话历史来自 ACP 回放，反重力对同时打开的会话如何加锁由官方运行时决定。桌面侧边栏、归档和既有会话分叉目前没有这版 ACP 的公开接口。代码审查由反重力执行并返回报告。 [Antigravity ACP 文档](https://antigravity.google/docs/ide/extensions/acp/)

## 服务条款

Google Antigravity 附加条款第 6 条允许把原样的官方运行时通过 ACP 接入第三方应用，或作为另一个 agent 的工具。桥接只启动官方 CLI，请求和会话由该运行时处理。登录、账户配额、权限规则和数据设置继续由 Antigravity 管理。仅委托你有权处理、且可以按账户适用条款提交给反重力的任务和文件。 [Antigravity 附加条款](https://antigravity.google/terms/)

## 本地验证

```sh
node bridge.mjs --help
node bridge.mjs doctor --root /absolute/path/to/your-project
npm test
ANTIGRAVITY_BRIDGE_LIVE=1 npm run test:live
```

离线测试使用模拟的 ACP 进程。实时测试通过实际的 `codex app-server` 加载 MCP，在临时目录执行文件任务、核对权限请求、阅读会话历史并续接。实时测试使用当前机器已登录的 Antigravity，因而需要访问它的本地会话缓存和服务。
