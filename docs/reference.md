# Antigravity Bridge 使用参考

[English](../README.md) · [简体中文](../README.zh-CN.md)

让本机 Codex 把一项任务交给 Google Antigravity，收回进度、权限请求和执行结果。Codex 插件自带本地 stdio MCP，通过官方 `agy acp --sandbox` 运行反重力。需要 Node.js 20+ 和 Antigravity CLI 1.5.31+。插件包含 [antigravity-collab](../skills/antigravity-collab/SKILL.md)，用于独立审查、疑难问题诊断、方案讨论和授权开发。

## 从 GitHub 安装

1. 安装 Node.js 20+ 和官方 Antigravity CLI。运行 `agy --version` 确认版本至少为 1.5.31，再运行 `agy`，用自己的账户登录。
2. 将这个仓库加入 Codex 的插件源并安装插件。

```sh
codex plugin marketplace add JLA97/antigravity-bridge
codex plugin add antigravity-bridge@antigravity-bridge
codex plugin list --marketplace antigravity-bridge
```

3. 若要启用本地协作提醒，在 Codex 桌面端「设置 → Hooks」或 CLI 的 `/hooks` 中检查本插件的两个钩子，确认信任后新开会话。脚本更新后可能需要重新检查。
4. 在 Codex 中说「让反重力独立审查当前改动，核实后由你修复确实存在的问题，再请它复审」。也可以要求只给诊断或方案。Codex 会话需允许交互确认，例如 `approval_policy = "on-request"`。

## 选择工作目录

安装后即可使用，无需配置目录白名单。Codex 会根据任务选择已有的项目、子目录或 Git worktree，并将绝对路径作为 `cwd` 传给反重力。你也可以直接说「让反重力在 `/absolute/path/to/project` 里检查测试入口」。新任务可以切换目录，续接或分叉会话时仍需使用原来的目录。

需要跨项目协作时，Codex 可以通过 `additionalDirectories` 为本回合添加最多 8 个目录。桥接会检查目录是否存在并解析符号链接。工作区的选择会影响反重力可自动编辑的文件范围，请只委托任务需要的目录。

## 可选设置

需要指定 CLI 路径或调整协作提示时，可以创建 `~/.config/antigravity-bridge/config.json`。两个字段都可省略。

```json
{
  "agy": "/absolute/path/to/agy",
  "collaboration": "suggest"
}
```

| 字段 | 行为 |
| --- | --- |
| `agy` | 当 Codex 找不到 `agy` 时，指定官方 CLI 的绝对路径。下次启动 ACP 进程时生效。 |
| `collaboration` | 默认 `suggest`，提示 Codex 在高风险改动后、连续两轮排查无进展时，或重大设计决策前提议协作。设为 `on-request` 可关闭主动提议。两种模式均需用户授权后才委托。更改此项后请新开 Codex 会话或重启 MCP 服务。 |

插件通过 MCP 指令和 Skill 提供协作策略，无需在 `AGENTS.md` 中重复配置。触发条件由 Codex 根据任务判断。用户已经授权的工作可以在原范围内继续，等待答复或明确拒绝后不重复提议。常规问答、普通文档、格式调整和简单改动通常由 Codex 直接完成。

### 独立咨询与追问

`antigravity_delegate` 沿用现有的 `purpose: "design"` 或 `"diagnosis"`。如果可以通过一次简单检查解决疑问，先做检查。遇到会改变决策的分歧，可以这样分两轮问。

1. 在新会话中给出事实和约束。例如「调用方超时后会重试。同一用户也可能连续发起两笔相同金额的支付。如何防止重复扣款，同时保留两笔有效支付？」涉及仓库时附上关键文件路径和实测结果。
2. 需要评估候选方案时，用原 `sessionId` 和 `mode: "resume"` 追问「按金额在八秒内去重，在哪些情况下会失败？」如果一开始就只想评估这个方案，可直接给出方案和验收条件。

证据足够时结束讨论。希望基于同一段历史探索其他路线时用 `fork`。需要新的独立判断时用 `new`，分叉会保留此前的假设。

### 主动协作检查

在支持[本地插件钩子](https://learn.chatgpt.com/docs/hooks)的 Codex 环境中，`suggest` 模式会在以下节点向模型补充内部提醒。

| 事件 | 检查内容 |
| --- | --- |
| `UserPromptSubmit` | 结合前文理解「可以做」等简短续接。首次编辑前检查重大设计取舍，两轮排查无进展时寻求诊断，高风险变更交付前寻求独立审查。 |
| `PostToolUse` · `update_plan` | 存在进行中步骤且没有已完成步骤时提醒设计讨论。全部完成时提醒审查。全待办和中间进度更新保持静默。 |
| `PostToolUse` · `apply_patch` | 提醒在交付前检查整轮变更。仅涉及文档（`.md`、`.mdx`、`.rst`、`.txt`）或常见 JS/TS 测试文件（如 `.test.mjs`、`.spec.tsx`）时跳过。混合补丁和移动文件同时检查所有路径。 |

满足协作条件时，提醒要求 Codex 在已有授权范围内调用反重力，缺少授权时询问一次。同意开发本身不代表授权委托。设计讨论和交付审查分别判断是否需要协作。同一高风险改动的多个补丁在完成后合并审查一次。重复提醒时继续跟进已有回合，或复用已核实的结果。

钩子只返回固定提示，不读取会话记录，不保存或转发输入，不调用模型，不拦截操作。每次仅判断当前事件，工具明确返回 `success: false` 时跳过。连续的代码补丁仍可能重复触发提醒。实际判断和执行由 Codex 完成，钩子无法保证协作一定发生。`on-request` 模式下钩子静默。

云端编排、未信任钩子或单独配置 MCP 时不会运行这些本地插件检查。通过 shell 等其他方式写文件不会触发补丁提醒。插件的 MCP 指令和 Skill 仍会提示 Codex 在规划、排查和交付时检查协作需求。

## 升级说明

- **0.8.4** 细化委托咨询的时机与提问方式。首轮独立判断，追问时复用会话并只补充新证据或候选方案。新增多轮咨询和跳过已解决问题的行为测试。
- **0.8.3** 两种模式的 MCP 指令均控制在 512 个字符内。协作提醒和 Skill 要求合并同一改动的审查，持续等待已启动的回合，并明确披露未完成的验证。新增慢审查行为测试。
- **0.8.2** 协作 Skill 提供六种可组合的协作模式。规划、排查和交付提醒新增对方案复杂度、目标偏移和验收证据的关注，沿用原有的授权和调用方式。
- **0.8.1** 缩短两个钩子的提示，明确协作时机和授权动作，减少计划和纯测试补丁的重复提醒。新增可选的 Codex 模型行为测试。
- **0.8.0** 增加规划和交付前的本地协作提醒，支持按需查询账户配额、上下文和累计 token，按历史回复分叉，发现 ACP 会话命令。请先升级到 [agy 1.5.31](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.31) 或更新版本。
- **0.7.1** 审查提示词与协作 Skill 补齐两条收敛纪律：常规迭代默认不翻无关历史旧账（直接依赖、触发/暴露缺陷或破坏不变量的旧代码及显式重构除外），修复复审仅核查增量 diff 并执行问题范围冻结（Issue Freeze）。
- **0.7** 细化独立评估与复核流程。咨询回合没有文字答复时返回 `incomplete`，保留 ACP 原始的 `stopReason`。审查工具也可传入 `additionalDirectories`，需 ACP 声明支持。

**0.6 起，安装版忽略旧配置中的 `roots` 和 `worktreeParents`。** 即使 `roots` 为空，Codex 也可以选择工作目录。如需固定范围，请使用下方的独立 MCP 和 `--root`。

本地开发可在仓库内用 `codex plugin marketplace add .` 注册源码。安装版使用缓存的副本，更新源码后重新运行 `codex plugin add antigravity-bridge@antigravity-bridge`，再新开 Codex 会话。

- **0.5** 增加增量轮询、任务列表、重启恢复、独立进程和用量统计。
- **0.4** 增加分叉、图片、模型发现与执行证据。支持项以本机 ACP 返回值为准。
- **0.3** 增加协作 Skill、目录检查、审批拒绝同步和审查保护。旧脚本需要给安装版的工作区操作补上 `cwd`，续接也会保留之前记录的执行模式。

## 手工接入 MCP

在源码目录开发或调试时，也可以直接配置 MCP。把 Node、桥接入口和允许委托的项目目录换成实际的绝对路径。每个 `--root` 允许接收该目录内的工作区和附加目录。手工启动时只有单根目录配置可省略 `cwd`。如需恢复任务，可在 `args` 末尾添加 `"--state-dir", "/absolute/private/state"`，请使用专用目录。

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
| `antigravity_capabilities` | 仅初始化 ACP，返回 CLI 版本和能力。传 `cwd` 检查具体目录。 |
| `antigravity_session_options` | 打开并关闭一个空会话，不发送提示词。返回模型、模式、思考等级和 `availableCommands` 命令名列表。可传 `model` 查询该模型的等级。 |
| `antigravity_usage` | 查询账户配额。可传 `sessionId` 同时查询会话用量，传 `refresh: true` 刷新账户配额。 |
| `antigravity_session_list` | 按 `cwd` 分页列出保存的 CLI 会话，可在每页按标题或 ID 筛选。 |
| `antigravity_session_read` | 读取活动回合或通过 ACP 回放已保存会话，附上可用的工具摘要。 |
| `antigravity_delegate` | 发送任务，支持 `new`、`resume`、`fork`。 |
| `antigravity_review_start` | 新建独立审查，可针对未提交修改、基准分支、指定提交或自定义范围。 |
| `antigravity_turn_list` | 按工作目录列出最近的回合和进程重启后可恢复的记录。 |
| `antigravity_turn_status` | 通过 `turnId` 获取完整快照，或传 `sinceCursor` 增量查看。 |
| `antigravity_turn_interrupt` | 中断执行并作废待审批请求。 |
| `antigravity_pending_approvals` | 查看当前进程的待审批操作和一次性选项。 |
| `antigravity_approval_respond` | 根据用户的决定允许一次或拒绝一次。 |

### 用量查询与能力发现

仅查账户时运行 `node bridge.mjs call antigravity_usage --root /absolute/path/to/project`，或在 MCP 工具中传入 `cwd`。需要同时查会话时，补充原会话的 `sessionId`。

- `source: "account"` 通过 `agy usage --json` 读取 `quota`。每项包含模型组 `group`、周期 `window`、剩余比例 `remainingRatio`、可用时的剩余次数 `remainingCount` 和重置时间 `resetAt`。同一 MCP 进程缓存最近一次成功结果 60 秒，切换目录或 CLI 路径会失效。查看 `quotaCached` 和毫秒时间戳 `quotaFetchedAt` 判断新鲜度。切换账户后传 `refresh: true`。
- `source: "session"` 在空闲会话里查询已声明的 `/usage`，无需模型调用。未收到命令声明时返回 `USAGE_UNAVAILABLE`。查询沿用目录校验和会话锁，不创建桥接回合，不记录报告。若账户配额单独获取失败，保留会话数据并返回 `quota: null` 和 `quotaError`。
- `source: "live"` 从当前 MCP 实例正在执行的会话读取内存快照，不向活动会话发送指令。此时 `sessionTokens` 为 `null`。日常进度轮询直接使用 `antigravity_turn_status`。
- `context` 包含 `used`、`size` 和占用比例 `ratio`。优先采用 ACP 事件（`contextSource: "usage_update"`），缺失时解析会话报告（`"report"`）。`sessionTokens` 是报告中的累计 token，包括续接和分叉继承的历史。单轮统计见回合的 `tokenUsage`。无法确认的数字返回 `null`。

`antigravity_capabilities` 中的 `prompt.audio`、`prompt.embeddedContext`、`mcp.http` 和 `turnUsage` 描述上游 ACP 能力。0.8.0 的委托参数仍仅支持图片附件，未开放 HTTP MCP 透传。会话命令通过 `antigravity_session_options` 查看，`availableCommands` 为 `null` 表示两秒内未收到列表。

### 从指定回复分叉

从 `antigravity_session_read` 返回的 `messages` 中选择一条 `role: "assistant"` 的 `messageId`，也可以使用回合结果的 `lastAssistantMessageId`。将原工作目录、会话 ID 和选中的消息 ID 传给 `antigravity_delegate`。

```json
{
  "cwd": "/absolute/path/to/project",
  "mode": "fork",
  "sessionId": "<原会话 ID>",
  "forkFromMessageId": "<助手消息 ID>",
  "purpose": "design",
  "prompt": "基于首轮审查的发现，评估另一种修复方案。"
}
```

分支包含目标消息所在的完整回合，不包含之后的讨论。省略 `forkFromMessageId` 时从末尾分叉。结果中的 `forkedFromSessionId` 和 `forkedFromMessageId` 可用于核对来源。指定的 ID 无效时查询原会话历史，不会自动改用末尾。分叉共享工作目录，文件状态不会回滚。

### 委托和复审

例如将一次独立诊断交给反重力，调用 `antigravity_delegate` 时传入以下参数。

```json
{
  "cwd": "/absolute/path/to/your-project",
  "purpose": "diagnosis",
  "prompt": "分析偶发的超时，给出可复现步骤、关键代码位置和未验证的假设。"
}
```

首轮只给目标、约束、原始现象和代码入口，暂不透露倾向的方案或根因。必须提及的假设要标明尚未验证。请反重力分别说明亲自复现的结果、静态推断、他人提供的证据和未能验证的部分。审查时要求报告实际核对的基准、变更范围和遗漏项。常规变更审查默认不翻无关历史旧账，除非本次改动直接依赖旧代码、触发或暴露其缺陷，或破坏其不变量；显式重构或专项审计则在 `instructions` 中说明范围。

Codex 对照代码、差异和测试核实关键结论。证据充分即可结束。出现实质分歧时，第二轮对照各自的解释，必要时第三轮只验证决定性的争议点。修复后通过 `antigravity_delegate`（`mode: "resume"`）回到原审查会话，仅传入自上次审查以来的修复增量 diff 和待复核问题清单：只验证旧缺陷是否修净以及本次修复是否引入新回归或破坏跨文件不变量（可参照原上下文核对），不再对未触碰的既有 diff 重新发散挑非阻断毛病；若新发现可信的 P0/阻断级问题则例外汇报（属纯历史旧账的单独标注待定范围）。原会话不可用时可用保留的修复增量另起 `purpose: "review"` 复审；若基准因 rebase 等大幅改写无法对齐，则显式重新建立首轮基准。检查受阻时保留权限限制，提供已有授权范围内的证据，并注明由谁取得。最终报告保留未解决的分歧。

- `purpose` 为 `review`、`diagnosis` 或 `design` 时使用 `plan`，提示只分析并拒绝 ACP 发来的权限升级请求。显式选择 `plan` 也会启用这层保护。审查会话的续接和分叉继承保护，实施修改请另开会话。**Plan 不等于操作系统级只读隔离**，反重力已获许可的操作可能不触发审批。
- `implementation` 是默认用途。安装版新建任务优先使用 `auto`，不可用时回退到 `default`，在 `executionModeFallback` 中注明。手工 MCP 默认 `default`。显式要求的模式、模型和思考等级若不可用会报错。实际值见 `executionMode`、`model` 和 `effort`。
- `auto` 可自动批准工作区编辑，默认在终端沙箱中执行命令。CLI 1.5.14+ 还可默认读取工作区外文件。用户的许可规则仍然生效。详见[执行模式](https://antigravity.google/docs/cli/modes/)。
- 同一任务跟进用 `mode: "resume"`，独立探索用 `mode: "fork"`。均需原始 `cwd` 和 `sessionId`。分叉会返回新的 `sessionId` 和 `forkedFromSessionId`。桥接记录缺失或过期且未指定用途和执行模式时，默认采用 `plan`。复审旧版本创建的会话可显式传入 `purpose: "review"`。附加目录 `additionalDirectories` 需重新传入。
- `images` 接受当前工作目录或本回合附加目录中的绝对路径，最多 4 张，合计 4 MiB，支持 PNG、JPEG、GIF、WebP。桥接会解析实际路径再检查范围，通过 ACP 发送图片内容。审查工具也接受图片、模型和思考等级。
- 每个回合使用独立的 `agy acp --sandbox` 进程。当前 MCP 实例会阻止同一会话并发操作及重叠目录中的并行写任务。分叉共享文件。并行开发应使用不同 worktree。跨 MCP 实例的会话锁由官方运行时管理。详见[官方 ACP 文档](https://antigravity.google/docs/ide/extensions/acp/)。

### 进度、审批与恢复

有独立工作可并行处理时，启动任务可传 `waitTimeoutMs: 0` 立即取回 `turnId`，此时 `sessionId` 可能仍为空。收到 `running_in_background` 后，用同一个 `turnId` 调用 `antigravity_turn_status`，建议传 `waitTimeoutMs: 30000`。只需最终答复时省略游标。一次等待超时后继续等，状态查询不会启动新的模型任务。

在作出相关决定或交付前，等待委托结束并核实结果。长时间没有输出时检查完整快照和待审批项，向用户说明进度。耗时较长、暂时无输出或本地测试通过都不能作为取消理由。仅按用户指示或为避免具体安全风险使用 `antigravity_turn_interrupt`。若任务未完成且无法恢复，交付时说明缺失的验证及其影响。

需要增量进度时，将上一份结果的 `cursor` 传给同一回合的 `sinceCursor`。当 `incremental` 为真时追加 `response`，按 `toolCallId` 更新工具、命令和文件变更。若有新 `plan` 则替换旧计划。审批始终使用最新完整列表。若 `cursorReset` 为真，丢弃旧视图。省略游标可重新获取完整快照。保留最近 48 个工具调用和回复末尾 48,000 个字符，截断时标记 `truncated`。

- `hasResponseText` 表示整个回合是否收到过非空白答复。最后一次增量为空也可能已收到完整答复。受保护的 `plan` 回合若以 `end_turn` 结束且从未返回正文，桥接会给出 `status: "incomplete"` 和 `incompleteReason: "empty_response"`。先读取完整快照和会话历史，再决定是否补充证据。普通实施任务可能仅有工具操作。
- `deniedPermissions` 统计被拒绝的请求。`lastDeniedPermission` 仅在内存中保留最近一次的工具摘要与原因。原因包括受保护的咨询（`protected_plan`）、缺少一次性选项（`no_one_time_option`）和用户拒绝（`user_rejected`）。收到文字答复后仍需核实被拒的操作是否影响结论。
- `antigravity_session_read` 的 `historyScope` 在续接或分叉且未回放旧消息时为 `current_turn`，此时 `truncated` 为真。其余情况为 `session`，仍受消息和工具记录的保留上限限制。桥接优先使用 ACP 的 `messageId` 区分消息。没有 ID 时，工具事件会分隔前后两次用户输入，同一回答中的文本片段会合并。缺少边界信息时，无法可靠区分连续的同角色消息。
- `commands`、`fileChanges`、`diffPreview` 和 `tokenUsage` 只使用 ACP 报告的数据。差异预览包括截短的修改前后文本。用量缺失时返回 `null`，有上下文用量时返回 `used`、`size` 和 `contextUsageRatio`。执行结果仍需结合代码、实际 diff 和测试核实。

`running_in_background` 表示仍在执行，`awaiting_approval` 表示等待决定。安装版确认表单中明确拒绝或提交未勾选的确认框会向 ACP 发送拒绝。关闭表单或超时会保留请求。返回的 `decisionSent` 只表示已发出决定，继续轮询至 `completed`、`incomplete`、`failed` 或 `interrupted`。

插件默认在 `~/.config/antigravity-bridge/state/` 保存最近 128 条任务元数据，包含目录、ID、模式、用途、时间及状态。该目录在 POSIX 上需为私有目录（0700），记录以 0600 原子写入。桥接不保存提示词、回复、图片、工具输出或审批内容。Antigravity 仍按自身设置保存历史。手工 MCP 默认只在内存中保留回合。

重启后通过 `antigravity_turn_list` 找回 `sessionId`。带 `recovered: true` 的记录只含元数据，之前未确认完成的任务标为 `detached`。旧进程的审批和运行连接无法接管。先用 `antigravity_session_read` 核实进度，再决定是否续接，桥接不会自动重放写操作。

## 服务条款

桥接只启动官方 CLI，请求和会话由该运行时处理。登录、账户配额、权限规则和数据设置继续由 Antigravity 管理。仅委托你有权处理、且可以按账户适用条款提交给反重力的任务和文件。 [Antigravity 附加条款](https://antigravity.google/terms/)

## 本地验证

```sh
node bridge.mjs --help
node bridge.mjs doctor --root /absolute/path/to/your-project
npm test
ANTIGRAVITY_BRIDGE_HOOKS=1 npm run test:live
ANTIGRAVITY_BRIDGE_BEHAVIOR=1 npm run test:behavior
ANTIGRAVITY_BRIDGE_LIVE=1 npm run test:live
ANTIGRAVITY_BRIDGE_LIVE=1 ANTIGRAVITY_BRIDGE_LIVE_PLUGIN=local npm run test:live
```

离线测试使用模拟的 ACP 进程。单独设置 `ANTIGRAVITY_BRIDGE_HOOKS=1` 时，在临时 Codex 主目录安装当前源码，用 `hooks/list` 验证发现结果，不更改信任状态或启动模型回合。

行为测试需要已登录的 Codex，会消耗模型额度。只读临时会话回放钩子生成的开发者指令，检查设计、诊断、审查、发布前需求核对、未授权时先询问、跳过常规任务和已解决的问题。多轮场景会检查首轮不夹带偏好方案，并在同一会话中追问该方案。另一个慢审查场景不回放钩子，模拟审查在 133 秒后才返回随机回执。测试检查同一变更只启动一次审查、查询次数受控、没有提前取消，并核对最终答复中的回执。可单独运行 `ANTIGRAVITY_BRIDGE_BEHAVIOR=1 node --test --test-name-pattern="slow review" test/behavior.test.mjs`。

行为测试只为临时 MCP 服务开放所需的模拟工具，不调用真实 agy，不更改本机钩子信任。模型输出可能波动，单次通过不能保证长期触发率，也不能验证宿主是否实际注入了提醒。

设置 `ANTIGRAVITY_BRIDGE_LIVE=1` 时，通过实际的 `codex app-server` 加载 MCP，在临时目录执行文件任务、核对权限请求、阅读会话历史并续接。设置 `ANTIGRAVITY_BRIDGE_LIVE_PLUGIN=local` 会在临时 Codex 主目录安装当前源码，额外验证 Skill 发现、表单、模型查询和会话分叉。实时测试使用当前机器已登录的 Antigravity，因而需要访问它的本地会话缓存和服务。
