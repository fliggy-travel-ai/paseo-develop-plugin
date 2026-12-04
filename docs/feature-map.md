# 开发自动化功能地图

模块条目对应 [MODULES](../paseo-github-subscriptions/server/modules/index.ts)。代码和测试路径以 `paseo-github-subscriptions/` 为根。配置项列出 `machine.json` 的开关和相关区块。功能、模块或验收入口改变时，在同一 PR 更新本页。

真机验证先按[插件验证技能](../.agents/skills/plugin-verification/SKILL.md)核对部署提交和模块状态。下列会发消息、建会话或改状态的场景使用验收会话。

## 插件部署

- **入口**　[部署技能](../.agents/skills/plugin-deployment/SKILL.md)和[部署脚本](../paseo-github-subscriptions/scripts/deploy.ts)。
- **行为**　试运行列出可能被打断的会话。正式部署直接重载，并尝试恢复被打断的会话。结束时检查临时检出的 Paseo 注册情况，发现匹配项时打印清理命令。

## `providers.cloudSession` · 云端会话

- **功能**　把云端 Claude Code 接入 Paseo，显示时间线，转发消息、提问和权限请求。
- **代码**　[Provider](../paseo-github-subscriptions/server/modules/providers-cloud-session/index.ts)、[云端转发程序](../paseo-cloud-session/cloud/README.md)。
- **测试**　`cloud-session.test.ts`、`cloud-monitor.test.ts`、`cloud-perm-resolve.test.ts`，以及云端程序的 `npm test`。
- **真机**　在新云端测试会话核对置顶工作区和双向消息。触发网页提问，在 Paseo 回答后核对网页选项与请求撤下。
- **配置**　默认开。区块 `cloudSession`，云端变量见转发程序指南。
- **已知问题**　收件队列在内存中。失联、重启与消息确认的限制见[云端指南](../paseo-cloud-session/cloud/README.md)。

## `providers.antigravity` · Antigravity 多账号

- **功能**　按隔离账号注册 Antigravity Provider，并显示可用模型与额度。ACP 同步 Paseo 0.19.0 的工具转发与失败识别。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/providers-antigravity/index.ts)。
- **测试**　`antigravity-provider.test.ts`、`provider-config.test.ts`。
- **真机**　对每个启用账号运行 `paseo provider diagnostic <providerId> --json`，核对命令、模型和新会话初始化。
- **配置**　默认关。区块 `antigravity`。
- **已知问题**　账号的 CLI 与登录独立维护。命令可用状态只代表基础探测结果。

## `providers.cloudGateway` · 云端会话转发

- **功能**　分离实例时，云端程序仍通过固定的主实例 ID 接入。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/providers-cloud-gateway/index.ts)。
- **测试**　`cloud-isolation.test.ts`、`roles.test.ts`。
- **真机**　在分离实例的主机上通过主实例查询云端状态。发一条面板测试消息，确认 Provider 实例的云端会话收到。
- **配置**　分离实例的主实例固定开启，转发受 `modules.providers.cloudSession` 控制。
- **已知问题**　主实例重载期间调用可能失败，由云端程序按原有规则重试。

## `github` · GitHub 订阅

- **功能**　让本机会话订阅 Issue、PR 或仓库，空闲时接收带原链接的事件摘要，Codex 家族可在工具之间同轮接收，并可使用会话工具发评论。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/github/index.ts)、[送达](../paseo-github-subscriptions/server/delivery.ts)。
- **测试**　`github-source.test.ts`、`delivery.test.ts`、`npm run test:daemon`。
- **真机**　在测试会话触发订阅事件。影子模式核对记录。实发模式分别在短命令和长命令期间触发，确认命令正常退出，并在工具间或轮次空闲时按发送编号读回一次。
- **配置**　默认开。订阅和影子模式在插件控制台设置。
- **已知问题**　送达以本机订阅会话为目标。派发、影子模式和同步限制见[事件与送达](../paseo-github-subscriptions/README.md#事件与送达)和[排队与重启规则](../paseo-github-subscriptions/docs/github-delivery.md)。

## `answer.presence` · 在场与问答

- **功能**　按在线、离线、自动模式选择人工问答和语音提醒策略。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/answer-presence/index.ts)、[在场判定](../paseo-github-subscriptions/server/presence.ts)。
- **测试**　`presence.test.ts`、`bluetooth-target.test.ts`、`speech.test.ts`。
- **真机**　两台主机核对蓝牙来源、在线时的语音提醒和离线时的答复选择。只用无副作用的测试提问。
- **配置**　默认开。区块 `ownerOnly`。在场来源和模式用插件控制台设置。
- **已知问题**　自动模式依赖选定主机的蓝牙和在场信号。合成失败切换系统语音。

## `answer.browser` · 网页 Claude

- **功能**　配对扩展，显示网页待答与额度，分组标签页并处理一次性权限。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/answer-browser/index.ts)、[扩展](../paseo-github-subscriptions/browser-extension/)。
- **测试**　`browser-approval.test.ts`、`browser-extension.test.ts`、`web-request-executor.test.ts`。
- **真机**　按扩展指南在测试浏览器配对。核对一条网页待答的送达、处理和撤下，以及五小时和周额度是否匹配网页。
- **配置**　默认开。扩展配对与自动操作由卡片开关管理。
- **已知问题**　网页作答要求唯一匹配页面。自动权限仅可点「Allow once」。

## `todo.stalled` · 停滞主会话

- **功能**　在待办总览提示长时间没有进展的主会话。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/todo-stalled/index.ts)、[判定](../paseo-github-subscriptions/server/stalled.ts)。
- **测试**　`stalled.test.ts`、`stalled-port.test.ts`。
- **真机**　对照测试主会话的阶段和最近活动，等判定周期后核对待办，恢复活动后核对撤下。
- **配置**　默认开。阈值与主机设置见[待办说明](../paseo-github-subscriptions/OVERVIEW.md#人工待办与停滞会话)。
- **已知问题**　判定依赖工作区角色和当前主机可见的活跃状态。

## `providers.defaults` · 新建会话默认设置

- **功能**　给新会话填入 Provider 对应的模式、速度和功能设置。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/providers-defaults/index.ts)、[配置脚本](../paseo-github-subscriptions/scripts/configure-provider-defaults.mjs)。
- **测试**　`agent-defaults.test.ts`、`configure-provider-defaults.test.mjs`。
- **真机**　核对配置读回后新建测试会话，检查实际模式、速度和自动接受选项。
- **配置**　默认关。区块 `agentDefaults`。
- **已知问题**　更具体的现有规则会保留。合并规则后检查顺序，现有会话继续使用各自设置。

## `providers.toolPermissions` · 工具权限自动批准

- **功能**　处理本机工具执行授权，并保留人工确认类请求。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/providers-tool-permissions/index.ts)。
- **测试**　`tool-permissions.test.ts`。
- **真机**　用测试会话触发无副作用的工具授权与计划确认，分别核对批准日志和仍需人工处理的请求。
- **配置**　默认开。用 `modules.providers.toolPermissions` 按主机设置。
- **已知问题**　范围限本机，Paseo 提问、模式变更和计划确认由人工处理。

## `answer.quietChildren` · 子会话免提醒

- **功能**　清理已处理的子会话提醒，按配置向主会话发送事件摘要。普通命令失败只记录，需接续的命令会附退出码和输出摘要。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/answer-quiet-children/index.ts)。
- **测试**　`quiet-policy.test.ts`、`quiet-resolver.test.ts`、`quiet-watchers.test.ts`。
- **真机**　让测试子会话完成一轮并触发一次授权。核对完成提醒按规则清理，授权提醒保留。启用转发时验主会话实收。
- **配置**　默认关。区块 `quietChildren`。
- **已知问题**　转发依赖可辨认的归属关系。规则见[问答模块](../paseo-github-subscriptions/docs/answer-usage-modules.md)。

## `answer.escalation` · 升级通知

- **功能**　将待答或错误通知发到选定的幕僚长会话或 webhook。会话通知用简明正文和必要字段。新项目默认提示，新工作区默认不提示。面板显示投递异常和多位总协调候选。会话通道选创建时间最新的候选，发送前再核对归档状态。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/answer-escalation/index.ts)。
- **测试**　`escalation-agent-channel.test.ts`、`escalation-delivery-health.test.ts`、`escalation-webhook.test.ts`。
- **真机**　用对应通道发送测试通知。核对实际接收者和投递审计。用一新一旧两个总协调验证新任实收及多候选告警，归档前任后核对告警消失。具备隔离测试通道时核对连续失败告警。
- **配置**　默认关。区块 `escalation`。
- **已知问题**　幕僚长通道的容量事件只写审计。结果未知时保留记录，由人工核对。

## `usage.claudeAccounts` · Claude 额度与续期

- **功能**　显示五小时及周额度、登录状态、会员到期和额度恢复提示。可按规则自动继续。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/usage-claude-accounts/index.ts)、[续期界面](../paseo-github-subscriptions/client/quota-resume/)。
- **测试**　`quota-module.test.ts`、`quota-renewal.test.ts`、`quota-resume-loop.test.ts`、`claude-membership.test.ts`。
- **真机**　分别核对账号额度、`claude-accounts.quota-waits` 和输入框标签。实际额度恢复时核对最多发一次继续。
- **配置**　默认开。区块 `claudeAccounts`。在标签或插件界面设置会话的自动继续。
- **已知问题**　better-paseo 可能隐藏聊天额度卡片。输入框标签提供补开入口。

## `usage.providerQuotas` · 其他 Provider 额度

- **功能**　在用量区和侧栏显示各 Provider 的窗口与余额。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/usage-provider-quotas/index.ts)。
- **测试**　`provider-quotas.test.ts`、`provider-quotas-usage.test.ts`。
- **真机**　每台主机逐个对账 `paseo provider ls --json` 与 `paseo usage ls --refresh --json`，检查隔离账号各自的结果。
- **配置**　默认关。区块 `providerQuotas`，用 `sources` 选来源。
- **已知问题**　Paseo 0.19.0 的默认 Antigravity 额度源需要显式刷新。启用多账号来源时，由它继续采集默认和隔离账号。

## `providers.quotaGate` · 新建会话额度检查

- **功能**　按实际窗口或余额拦截新建会话，并列出本机备选。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/providers-quota-gate/index.ts)。
- **测试**　`providers-quota-gate.test.ts`、`quota-gate-daemon.ts`。
- **真机**　用测试账号验证拒绝与允许的分支，检查提示中的备选与本机额度一致。
- **配置**　默认开。区块 `quotaGate`。
- **已知问题**　只检查新建会话。额度无法判断时允许创建并记录警告。

## `providers.quotaTool` · 跨主机额度查询

- **功能**　用 `provider_quotas` 汇总已配对主机的账号额度与并发。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/providers-quota-tool/index.ts)、[契约](../paseo-github-subscriptions/shared/provider-quota-tool.ts)。
- **测试**　`providers-quota-tool.test.ts`。
- **真机**　查询 `provider_quotas(includeUnavailable: true)`，与两台主机各自用量和并发对账，核对去重及失败显示。
- **配置**　默认开。查询附带使用 `quotaGate.excludeProviders`。
- **已知问题**　额度可读时并发仍可能未知。见[输出说明](../paseo-github-subscriptions/docs/provider-quotas.md)。

## `todo` · 人工待办

- **功能**　汇总人工提问、升级事件和其他需处理的事项。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/todo/index.ts)、[待办服务](../paseo-github-subscriptions/server/todo.ts)。
- **测试**　`todo.test.ts`、`browser-questions.test.ts`、`task-overview-alerts.test.ts`。
- **真机**　两台主机各触发一条测试事项。从任一端核对待办、来源和处理后撤下。
- **配置**　默认开。内容随问答、云端会话和任务概览等来源模块变化。
- **已知问题**　跨主机待办要求两边插件都能返回相容的数据。

## `dispatch.finalize` · 主会话收尾

- **功能**　收到收尾信号后更新主会话收尾记录，并通知总协调会话。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/dispatch-finalize/index.ts)。
- **测试**　`dispatch-finalize.test.ts`、`dispatch-baseline.test.ts`、`notifier-delivery-health.test.ts`。
- **真机**　让测试主会话满足收尾条件，核对记录、标签和通知接收情况。读 `modules.status`，本模块没有 `alert`。具备隔离测试通道时，核对连续投递失败后控制台顶部出现告警、恢复送达后消失。
- **配置**　默认关。用 `modules.dispatch.finalize` 设置。
- **已知问题**　依赖会话角色和收尾条件。未知投递结果需人工核对。连续失败计数只在内存中，重载后清零。

## `capacity.mainSessions` · 容量与换号

- **功能**　按阶段与双窗口估算 Claude 容量，对照同主机账号并评估迁移目标。支持排队原地切换 Provider、撤回和回退新建接任。快照保留空闲非主会话，额度消耗计 0。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/capacity/index.ts)。
- **测试**　`capacity-stage.test.ts`、`capacity-samples.test.ts`、`capacity-snapshot.test.ts`、`capacity-migrate.test.ts`、`capacity-recovery.test.ts`、`notifier-delivery-health.test.ts`。
- **原地切换验收**　`node --experimental-strip-types tests/daemon-provider-switch.ts` 在隔离 Paseo 守护进程验证待答、提交和撤回。
- **合并前试算**　从运行中的插件导出匿名容量输入，再用候选代码离线对比每个账号的席位。步骤见[实时快照试算](../.agents/skills/plugin-development/SKILL.md#实时快照试算)。
- **真机**　将 `capacity.snapshot` 的窗口、阶段负载及账号排序与真实会话对账。只用验收会话验证迁移和通知。连续投递失败告警的核对方法同 `dispatch.finalize`。
- **配置**　默认关。区块 `capacity`。
- **已知问题**　容量取决于可读会话和额度。原生待答提问要先答复，排队切换才会执行。结果未知时先读回。

## `heartbeats` · 定时心跳

- **功能**　在代理视图管理心跳，输入框旁显示数量。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/heartbeats/index.ts)、[心跳面板](../paseo-github-subscriptions/client/heartbeats/)。
- **测试**　`heartbeats.test.ts`。
- **真机**　用 Command Center 打开面板，创建测试心跳，核对列表、气泡和实际触发。
- **配置**　主实例固定开启。计划由 Paseo 保存。
- **已知问题**　心跳面板按当前代理读本机计划。

## `schedules.workspaces` · 定时任务工作区

- **功能**　为周期任务建立或识别对应工作区，并按周期命名前缀。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/schedule-workspaces/index.ts)、[检查脚本](../paseo-github-subscriptions/scripts/check-schedule-workspaces.ts)。
- **测试**　`schedule-workspaces.test.ts`、`schedule-workspaces-check.test.ts`。
- **真机**　运行 `npm run check:schedules` 检查模块，再对照实际定时任务和工作区名称。
- **配置**　默认开。用 `modules.schedules.workspaces` 设置。
- **已知问题**　工作区分类依赖 Paseo 提供任务标识和周期。

## `ops.hostDisk` · 主机磁盘告警

- **功能**　读取本机磁盘和可选的内存余量，将告警交给总协调会话。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/ops-host-disk/index.ts)。
- **测试**　`host-disk.test.ts`。
- **真机**　在验收环境用测试阈值覆盖正常与低余量两种状态，核对接收会话及重复间隔。
- **配置**　默认开。区块 `hostDisk`。
- **已知问题**　没有总协调会话且未设置清理会话时只写日志。

## `ops.finishLoop` · 完成通知空转

- **功能**　检测本机同一对会话反复被对方的完成通知唤醒。每起事件向幕僚长发一行告警，确认会话通道无法投递时改用升级通知 Webhook。Paseo 0.18.2 上有时间线证据的归档会话唤醒按每次归档告警一次。控制台显示结果。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/finish-loop/index.ts)、[判定与验证](../paseo-github-subscriptions/docs/finish-loop.md)。
- **测试**　`finish-loop.test.ts`、`tests/daemon-finish-loop.ts baseline|candidate`。
- **真机**　双机隔离守护进程运行同一对照脚本。检查活动会话的队列撤回或检测状态、幕僚长实收及模块开关。归档用例用隔离守护进程核对原生通知和队列接口回执。
- **配置**　主实例默认开。收件人使用 `escalation.target`，备用通道使用 `escalation.webhook`。在 `modules` 中设置 `"ops.finishLoop": false` 可关闭。
- **范围**　0.18.2 检测并告警。0.19.0 可撤回严格匹配且仍在队列中的单条通知。跨主机的往返轮次需要两端可关联的证据，当前只检测同一主机上的会话对。

## `ops.hostCompatibility` · 宿主 Paseo 兼容性

- **功能**　各主机启动时和每小时读本机守护进程握手版本及插件日志。版本与构建 SDK 不同或出现协议校验失败时，经升级通知发一行告警。同一次版本观察跨重载去重。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/ops-host-compatibility/index.ts)。
- **测试**　`retro-self-checks.test.ts`。
- **真机**　逐台比对守护进程版本和升级通知。隔离环境覆盖版本不一致、版本一致但协议校验失败、重载去重和投递回执。
- **配置**　主实例默认开。用 `modules.ops.hostCompatibility` 设置，通知沿用 `escalation`。

## 模块状态 · 钩子与定时任务耗时

- **功能**　钩子与定时任务执行超过 5 秒时写日志，`modules.status` 显示该模块最近一次慢调用。
- **代码**　[计时](../paseo-github-subscriptions/server/core/call-timing.ts)、[模块框架](../paseo-github-subscriptions/server/core/modules.ts)。
- **测试**　`retro-self-checks.test.ts`。
- **真机**　用隔离夹具执行一次慢观测钩子和一次慢定时任务，核对 Paseo 能及时继续，日志与 `lastSlowCall` 一致。正常触发归档、工具权限和轮次事实回填，核对后台结果。

## `workspace.status` · 工作区徽标

- **功能**　在 Paseo 侧栏显示活跃心跳、后台任务、GitHub 订阅和运行中的子会话数。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/workspace-status/index.ts)、[客户端](../paseo-github-subscriptions/client/workspace-status/)。
- **测试**　`workspace-status.test.ts`。
- **真机**　在两台客户端比对 `workspace-status.snapshot`、实际会话与任务列表、徽标显示。
- **配置**　默认开。徽标可在 Paseo 的「显示」菜单选择。
- **已知问题**　跨主机数字取已配对且可读的主机。

## `taskOverview.sessions` · 任务概览会话事实

- **功能**　为主会话侧栏提供子会话状态、待办和上下文数据。窗口上限优先读最近一次用量，其次查 Provider 模型目录。收到时间线回退事件后，重新读取剩余时间线。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/task-overview-sessions/index.ts)。
- **测试**　`task-overview-sessions.test.ts`。
- **真机**　用 `task_overview_get` 比对不同主机的子会话与 Paseo 会话状态、待办和上下文。
- **配置**　默认开。区块 `taskOverviewSessions`。
- **已知问题**　未跟踪会话只返回基础事实。订阅上限和用量来源见[模块规则](../paseo-github-subscriptions/docs/task-overview.md#4-会话事实采集)。

## `taskOverview.registry` · 任务概览登记

- **功能**　在主会话工作区显示工单、依赖、会话和事件，可通过三个工具登记和查询。每小时对缺标签或登记的候选主会话发一次提醒。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/task-overview-registry/index.ts)、[客户端](../paseo-github-subscriptions/client/task-overview/)。
- **测试**　`task-overview-registry.test.ts`、`task-overview-events.test.ts`、`task-overview-ui.test.ts`。提醒覆盖在 `retro-self-checks.test.ts`。
- **真机**　用带标签的主会话登记及更新测试工单，在右侧栏核对拓扑和事件，并验证子会话写入被拒。用标题含「主会话」和派发过子会话的未登记测试会话核对实收，下次巡检核对去重。
- **配置**　默认开。区块 `taskOverview`。
- **已知问题**　仅靠置顶识别的主会话无标题栏按钮。云端工具可用性待真机确认。

## `taskOverview.alerts` · 任务概览告警

- **功能**　将工单的「需要你」投到人工待办。向主会话提示上下文停派和交接门槛，按会话与门槛去重；来源会话归档或关闭时撤回仍在队列中的告警。
- **代码**　[模块](../paseo-github-subscriptions/server/modules/task-overview-alerts/index.ts)。
- **测试**　`task-overview-alerts.test.ts`、`task-overview.test.ts`。
- **真机**　登记测试工单的人工卡点后解除，检查待办、语音与标题栏数字。用测试会话核对停派、交接、再次越线去重和归档后撤回队列项。
- **配置**　默认开。使用 `taskOverview` 的上下文告警阈值。
- **已知问题**　投递结果未知时保留待办并避免重复提醒。
