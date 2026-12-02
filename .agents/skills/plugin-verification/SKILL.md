---
name: plugin-verification
description: 开发自动化插件每次改动、部署或 Paseo 升级后做真机功能验收时使用。用于防止只看单测和 running 状态导致线上功能静默失效。
---

# 验证开发自动化插件功能

本技能规定代码改动、部署或 Paseo 升级后的**真机功能验收**步骤。所有改动都必须按本技能在真实主机上核对业务结果，不能跳过。

## 核心红线

- **单测和静态检查不能替代真机验收**：`npm run check`、`npm run check:paseo`、假环境夹具和预览 GIF 只能证明代码可编译、契约通过，不能证明真实主机上的环境、代理、凭据存储和 Paseo 实际版本行为一致。
- **插件 `running` 不能替代功能可用**：`deploy.ts` 只校验插件状态为 `running` 和定时任务工作区模块运行，不会发现额度静默漏采、远端超时、账号串号或界面数据错误。
- **双机都要验**：Mac mini 和 MacBook 的 Paseo 版本、代理配置、登录方式（钥匙串与隔离文件）和 `machine.json` 启用模块各不相同。两台主机都要逐台验收，不能只验一台推另一台。
- **未验完或未通过不得宣称完成**：任一项失败、超时或因环境受限未验证时，必须如实报告失败项或未验项；线上已受损时按 [部署技能](../plugin-deployment/SKILL.md#回滚) 立即回滚。

## 通用验收流程

1. **先记基线（复现问题）**：改缺陷前先在受影响主机记下复现现象（命令与原始摘要），避免改完后无法对比是否真的修复。
2. **确认代码已真实上线**：每台主机核对 `~/.paseo/local-plugins/github-subscriptions/.deployment.json` 的 `commit` 等于目标提交，且 `paseo plugin logs github-subscriptions` 在本次重载之后没有模块注册失败或未捕获错误。
3. **核对模块运行状态**：在安装目录运行 `node --import ./tests/resolve-js-to-ts.mjs --experimental-strip-types scripts/rpc.ts modules.status '{}'`，确认本次涉及的模块处于运行状态且无配置报错。
4. **执行受影响模块的端到端验收**：按下方「按模块验收矩阵」在两台主机分别执行真实查询或触发操作，核对**实际业务输出**。
5. **模块开关**：改动涉及告警或提示条时，关闭对应模块后核对告警撤下，重新开启后核对告警按当前状态显示。只在测试主机或用户同意时切换开关；验收后恢复原值并读回。
6. **留存验收记录**：把主机、提交号、执行的命令、通过判据和脱敏结果摘要写入 PR 描述或本仓库 Issue（不写邮箱、令牌、真实主机地址和个人路径）。

## 按模块验收矩阵

每次改动涉及下表中的哪一类，就必须逐条执行对应验收项。

### 1. 额度来源、额度拦截与跨主机额度查询

涉及模块：`usage.providerQuotas`、`usage.claudeAccounts`、`providers.quotaGate`、`providers.quotaTool`。

1. **逐主机覆盖率对账**：在 Mac mini 和 MacBook 分别运行 `paseo provider ls --json` 与 `paseo usage ls --refresh --json`（如只验证缓存可读可先不带 `--refresh`）。逐个核对：
   - 每个已启用且本插件或内置来源应覆盖的 Provider，在 `usage ls` 中都必须出现对应条目，不得静默缺失；
   - 对应条目的 `report.status` 为 `available` 且返回有效 `windows` / `balances`（已知耗尽或登录过期账号须明确返回对应错误类别，而不是静默消失）。
2. **跨主机去重不掩盖单机漏采**：调用 `scripts/rpc.ts providers.quotas.fleet '{}'` 或会话内 `provider_quotas(includeUnavailable: true)`：
   - 核对顶部主机行两台主机均为 `ok`，无超时报错；
   - 结合第 1 步的单机 `usage ls`，确认每台主机本身都能独立采到额度，而不是靠另一台同账号主机去重“代填”。
3. **多账号不串号**：同一类型存在默认账号和隔离账号时，核对各账号返回的窗口剩余比例或重置时间彼此独立，未被默认钥匙串覆盖。

### 2. Paseo 升级或内置插件变更

1. **双向核对内置插件**：在两台主机查看 `/Applications/Paseo.app/Contents/Resources/builtin-plugins/` 及其 `index.server.ts`：
   - **查新增**：确认没有与本插件同名的 Provider ID、额度来源 ID 或 RPC（防重名导致插件整体停止）；
   - **查删除与改名**：确认本插件跳过或依赖的内置来源（如 `coveredByOfficialUsage`、`builtinSources`）在当前 Paseo 版本上仍真实存在；若上游已移除，立即补回对应覆盖逻辑。
2. **核对双机 Paseo 版本**：记录 Mac mini 和 MacBook 各自的 Paseo 版本，在两台主机分别跑受影响模块的端到端验收。

### 3. Provider 注册与账号接入

涉及模块：`providers.antigravity`、`providers.cloudSession`、`providers.cloudGateway`、`providers.defaults`、`providers.toolPermissions`。

- 不能只看 `paseo provider ls --json` 为 `available`（状态检查常只校验 CLI 版本）。
- 必须用 `paseo provider diagnostic <providerId> --json` 核对实际命令路径、环境与模型列表，并验证对应账号的额度查询或真实会话初始化无报错。

### 4. 侧栏徽标与客户端界面

涉及模块：`workspace.status`、`client/`。

- 在两台主机调用对应只读快照 RPC（如 `workspace-status.snapshot`），拿返回数字与 `paseo agent ls` / `paseo schedule ls` 等原生命令结果逐项对账；
- 确认真实 Paseo 客户端界面可见且数据与 RPC 一致，不以离线预览替代真机验收。

### 5. GitHub 订阅、问答、待办、心跳、定时任务与容量

涉及模块：`github`、`answer.*`、`todo*`、`heartbeats`、`schedules.workspaces`、`dispatch.finalize`、`capacity.mainSessions`、`ops.hostDisk`。任务概览见第 6 节。

- 除 `modules.status` 外，运行 `scripts/rpc.ts <模块快照方法> '{}'` 核对状态字段与目标行为一致；
- 涉及跨主机转发的功能（问答在场判定、待办总览、停滞会话、侧栏状态），必须核对两台主机部署的提交号相同，并在发起端验证远端数据已真实汇聚。

**心跳面板**：核对 `modules.status` 中 `heartbeats` 为运行中。用 Command Center 搜索「打开心跳面板」。在测试会话运行 `paseo heartbeat create` 或调用 `create_heartbeat`，确认面板和输入框旁的气泡显示本次心跳。等一次触发并核对会话收到提示。记录可见结果和触发时间。

### 6. 主会话任务概览

涉及模块：`taskOverview.sessions`、`taskOverview.registry`、`taskOverview.alerts`，以及 `client/task-overview/`。规则见 [任务概览模块规则](../../../paseo-github-subscriptions/docs/task-overview.md)。

准备：

- 选一个真实需求的主会话。它要带 `role=main` 和 `need=<单号>` 标签，工作区名是 `<单号>【<阶段>】<需求名>`。
- 子会话至少有：
  - Mac mini 上一个 Claude 会话；
  - MacBook 上一个 Codex 会话和一个 Antigravity 会话；
  - 条件允许时加一个云端会话。
- 每个子会话都带同一个 `need` 标签。
- 下文 `<号>` 指需求单号。

步骤：

1. **两台主机提交相同，模块在运行**：
   - 在两台主机分别核对 `.deployment.json` 的 `commit` 相同。
   - 在两台主机分别运行 `scripts/rpc.ts modules.status '{}'`，确认三个模块都是 `running`。两台主机提交不同时停止验收（人工待办的新类型 `need` 会让旧版主机读失败）。
2. **工具注入和权限**：
   - 主会话的工具列表有 `task_overview_register`、`task_overview_update`、`task_overview_get`。
   - 子会话没有这三个工具；如有，调用写工具应返回“只有带 role=main 标签的主会话可以登记任务概览”。
   - 总协调会话调用写工具被拒绝。
3. **登记和需求文件**：
   - 主会话调用 `task_overview_register` 登记至少 3 个工单，其中一条依赖。返回中有版本号、工单数和依赖数。
   - 再登记一次成环的依赖，返回“依赖成环”，并写出任务名称。
   - 在主会话所在主机运行 `stat -f '%Lp' "$PASEO_HOME/github-subscriptions/task-overview/needs"` 得到 `700`；对 `<号>.json` 运行同一命令得到 `600`。
4. **会话事实**：主会话调用 `task_overview_get`，`include` 填 `["sessions","context"]`。逐个子会话核对：
   - 状态：与 `paseo ls --json` 一致。
   - 待办和“现在在做”：
     - Claude 写进行中项的描述；
     - Codex 写进行中项的文字；
     - Antigravity 标“推测”；
     - 云端会话写“这个会话没有待办清单”。
   - 上下文数字和来源：与 `paseo inspect <会话> --json` 的上下文用量一致。上下文未知时，卡片写出原因（Provider 不报告用量，或还没有用量数据）。
   - 只有后台任务在跑（例如等 CI）的子会话，不显示“卡住”。
   - 最后活动时间：在会话最近一次输出之后。
   - MacBook 上的子会话数据完整，主机状态都是 `ok`，没有“部分数据”。
5. **右侧栏（桌面版，两台主机各验一次）**：
   - 打开主会话工作区。右侧栏自动展开，并选中「任务概览」。
   - 改选「文件」，用 Paseo 自带按钮收起再打开，仍是「文件」。
   - 重启 Paseo 应用后再打开这个工作区，不再自动改选。
   - 本次部署后第一次打开：已自动选中过的主会话工作区，每台设备会再自动选中一次。这是预期行为。
   - 在同一工作区切到子会话标签，「任务概览」内容不变。
   - 标题栏按钮的数字等于卡点中「需要你」加「在等你」的条数。
   - 子会话卡片的「打开会话」能跳到另一台主机的会话。客户端不能切换主机时，卡片提示切到该主机后再打开，不会跳错。
   - 只靠置顶判定、没有 `role=main` 标签的主会话没有标题栏按钮（已知限制），用 Command Center「打开任务概览」能打开。
   - 录 GIF 交给主会话核对界面。
6. **手机**：
   - 打开主会话工作区，右侧栏不自动打开。
   - 手动打开 Explorer 能看到「任务概览」，默认是列表视图。
7. **「需要你」和人工待办**：
   - 主会话对一个工单登记 `ticket.state`，`state` 填 `blocked`，`blockedNeeds` 填一句话。
   - 一个推导周期内（默认 60 秒）：
     - 人工待办出现“需要你”一条；
     - 在线模式下播报一次；
     - 卡点列表和标题栏数字加 1。
   - 再登记 `state` 为 `auto`，这条待办移出。
   - 播报没播出或回执未知时，不重复播报，待办保留到卡点解除。
8. **事件**：
   - 运行 `scripts/rpc.ts task-overview.events '{"need":"<号>"}'`，结果中有第 3 步和第 7 步产生的事件。
   - 事件文字用任务名称和会话名称，不含命令或错误原文。
9. **告警**（只在一台主机验）：
   - 在该主机 `machine.json` 的 `taskOverview` 区块临时把 `smartZoneTokens` 设为低于某个运行中子会话当前占用的值，然后重载插件。
   - 主会话应收到一条「【任务概览告警】」消息，等两个推导周期后不再重复。插件日志中如有“发送结果未知”，确认没有重发。
   - 改回原值并重载，确认 `modules.status` 恢复正常。
10. **收尾**：
    - 用测试需求或已收尾的需求核对：主会话工作区名阶段为「已完成」后，一个推导周期内（默认 60 秒）需求文件中有 `closedAt`。
    - 不要为验收删除真实需求的文件。`retentionDays` 到期删除只用单元测试覆盖。
11. **日志**：两台主机本次重载后，`paseo plugin logs github-subscriptions` 没有任务概览相关的报错。

### 7. 额度续期（额度用尽后自动继续）

涉及模块：`usage.claudeAccounts` 的自动继续部分、`client/quota-resume/`。在 Mac mini 和 MacBook 各做一次，其中至少一台装有 better-paseo。

1. **服务端状态**：找一个刚报额度用尽的 Claude 会话（或等待真实额度用尽）。运行 `scripts/rpc.ts claude-accounts.quota-waits '{}'`，核对该会话出现，`phase`、`retryAt` 与 `paseo usage --agent <会话> --json` 的 5 小时窗口重置时间（加 30 秒）一致；`autoResume` 与 `quota/enabled-agents.json`、`disabled-agents.json` 和默认值一致。
2. **标签**：在真实 Paseo 客户端打开该会话，输入框上方有额度标签，倒计时与 `retryAt` 相差不超过一分钟。装 better-paseo 的主机上，聊天中没有额度卡片时标签仍显示。
3. **开关**：点开标签切换「额度恢复后自动继续」，读回 `quota-waits` 的 `autoResume` 和两个选择文件；没装 better-paseo 的主机上，卡片勾选框立即显示同一个值（不等轮询），反向在卡片上切换后标签也立即跟着变。
4. **预计恢复**：额度刚用尽、后台还没确认重置时间时，`phase` 为 `estimated`，标签写“额度 · 预计 X 后恢复”，不写“后继续”。
5. **已恢复、未开自动继续**：自动继续关着，等到重置时间过后，核对没有发送，`phase` 为 `recovered`，标签仍显示“额度 · 已恢复，未开自动继续”。在标签中开启自动继续，30 秒内只发送一次继续消息，标签消失。装 better-paseo 的主机必须做这一项：标签是唯一的补开入口。
6. **消失**：额度恢复后给会话发一条消息，新轮次正常结束后，15 秒内标签消失，`quota-waits` 不再返回该会话；或等到重置时间，自动继续开着时核对只发送一次继续消息、标签消失。
7. **再次唤醒不重排**：额度仍耗尽时，给等待中的会话发消息或等心跳计划触发，新轮次又因额度用尽结束。核对 `quota-waits` 中该会话的 `retryAt` 不变，标签不消失；插件日志不出现这个会话的“已取消待恢复任务”和新的“已安排额度恢复后继续”。如果是主会话，升级通知审计日志 `escalation/events.jsonl` 中同一重置时间只有一条 `queued` 的出错事件，键以 `quota-error:` 开头。
8. **不替用户重发**：插件日志出现“发送结果未知”时，核对没有第二次发送。

第 5、6 步“等到重置时间”的做法：

- 用 `quota-waits` 返回的该会话 `retryAt`（毫秒时间戳）换成带时区的时间，再调等待脚本：
  `node --experimental-strip-types scripts/wait-until.ts "$(node -e 'console.log(new Date(Number(process.argv[1])).toISOString())' <retryAt>)"`。
  脚本到时返回，并打印 UTC 时间和本机时间。
- 不要用不带时区的本机时分（例如 `date +%H%M`）比较。本机时区和 Provider 所在时区可以不同，会提前或推后几个小时。
- 告诉用户的时刻写明时区，例如“18:20:30 UTC（太平洋时间 10:20:30）”。

### 8. 对外通知的失败告警

涉及升级通知、收尾通知、容量和换号通知，以及以后新增的对外通知。

1. **正常状态**：两台主机运行 `scripts/rpc.ts modules.status '{}'`，发通知的模块没有 `alert`；升级通知读 `escalation.snapshot` 的 `error`。
2. **失败可见**：只在隔离测试通道或用户同意的时段制造失败（例如把测试主机的投递目标指向不存在的幕僚长会话）。连续失败达到阈值后，控制台顶部出现告警，文案写出通知类别、次数和原因，「查看」打开对应面板。不改生产凭据，不改钥匙串。
3. **恢复**：恢复投递目标，下一次送达后告警消失。
4. 不具备隔离测试通道时，在验收记录中写明这一项未验证和原因。

## 验收报告格式

交付给用户或写入需求 Issue 时，按以下结构如实给出结论（脱敏输出）：

- **提交与主机**：部署的提交号，以及 Mac mini、MacBook 各自的部署状态与 Paseo 版本。
- **实机验证项**：逐条列出执行的命令/接口、预期结果和实际结果。
- **日志检查**：本次重载后 `paseo plugin logs github-subscriptions` 是否零报错。
- **未验证或受限项**：如有未覆盖场景，明确写清原因，不省略。
