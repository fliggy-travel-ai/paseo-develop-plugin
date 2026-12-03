【需主会话决定】#153 完成通知空转方案，待审

建议先从两端的转达调用消除新订阅，再由插件检测已发生的空转。Paseo 0.19.0 可尝试撤回一条仍在队列中的空转通知。0.18.2 首版建议只检测和告警，取消回合仅作为隔离验证项。请主会话确认这项双机差异、转达规则的发布归属，以及 0.19.0 的自动撤回范围，回复「放行」后进入实现。

## 1. 两个版本的能力

Mac mini 守护进程为 0.18.2，MacBook 为 0.19.0，两端均已只读查询 `paseo daemon status --json` 的 `daemonVersion`。解包两个版本的 npm 发布包核对 `@getpaseo/plugin`、`@getpaseo/client`、`@getpaseo/protocol` 的 `.d.ts`、`.js`，并追踪 `@getpaseo/server` 中对应的执行路径。两端应用包中 `dist/server/lifecycle.js`、`dist/daemon-client-core.js`、`dist/messages.js`、核心订阅管理器和 MCP 工具实现这五个文件逐一与各自版本的 npm 构件做 SHA-256 对账，全部一致。当前插件分支依赖固定在 0.18.2。 [0.18.2 发布](https://github.com/getpaseo/paseo/releases/tag/v0.18.2) · [0.19.0 发布](https://github.com/getpaseo/paseo/releases/tag/v0.19.0)

| 问题 | 0.18.2 | 0.19.0 |
| --- | --- | --- |
| 查谁订阅了谁、查询 `notifyOnFinish` | 无公开查询。可观察会话身份、完成回执痕迹、部分工具调用记录 | 同左，另可读取尚在排队的消息及结构化来源 |
| 拦截或改写内置 `send_agent_prompt`、`create_agent` 的订阅参数 | 无工具调用拦截钩子。创建钩子只收创建配置 | 同左 |
| 在投递前丢弃完成通知 | 无投递前钩子，无公开队列撤回 | 无投递前钩子。已入队、仍可撤回的单条通知可按 ID 撤回，存在派发竞态 |
| 取消既有完成订阅 | 无按边查询或取消的公开接口 | 同左。撤回**仍在队列中的原始提示**会连带清理与该提示 ID 绑定的订阅意图。撤回**完成通知本身**只处理该条通知 |
| 暂停或打断 | 可取消当前运行的回合、更新标签、显示插件告警。空闲时 Stop 无效 | 同左，优先用范围更小的队列撤回 |

- **插件钩子。** 两版 `@getpaseo/plugin/dist/server/lifecycle.d.ts` 的 `PluginHookRequests`、`PluginHookEvents` 与 `lifecycle.js` 的注册表显示，`agent.create.before` 只有 `config/env/metadata/workspaceId`，守护进程用严格 schema 校验。MCP `create_agent` 把 `notifyOnFinish` 保留在外层，创建完成后由 `createAgentCommand` 自己注册。会话作用域创建默认订阅。会话作用域 `send_agent_prompt` 在发送路径独立注册，省略参数时默认订阅，必须显式传 `false`。跨主机转发也由 MCP 层处理。生命周期的 `agent.turn.before/after` 均为非等待事件，after 不携带时间线。内置工具同名会被 `registerPluginTools` 跳过。现有 `providers-defaults/index.ts:35` 修改创建配置，`github/index.ts:42` 在 `agent.open.before` 注入自有工具，两种做法均无法包装内置工具。 [0.18.2 钩子](https://github.com/getpaseo/paseo/blob/v0.18.2/packages/plugin/src/server/lifecycle.ts) · [0.19.0 钩子](https://github.com/getpaseo/paseo/blob/v0.19.0/packages/plugin/src/server/lifecycle.ts) · [0.18.2 MCP 实现](https://github.com/getpaseo/paseo/blob/v0.18.2/packages/server/src/server/agent/tools/paseo-tools.ts) · [0.19.0 MCP 实现](https://github.com/getpaseo/paseo/blob/v0.19.0/packages/server/src/server/agent/tools/paseo-tools.ts)
- **订阅与时间线。** 两版核心在 `finish-subscriptions/index.js`、`internal/json-store.js` 管理持久化意图与内存观察。公开快照及生命周期对象无此关系，时间线订阅只跟踪时间线。两版 `@getpaseo/protocol/dist/agent-message.js` 都定义了带来源的 `AgentMessageSchema`，但发布实现的完成通知通常投影成 `agent_finished` 工具行，只有文本及展示标签。旧存量可能有 `agentMessage.event=finished` 和结构化 sender。普通对等消息是 `agent_message`，`event=message` 本身不带订阅开关。历史工具行可能保留目标和入参，需结合成功回执判断曾请求注册，无法据此证明当前仍有订阅。 [0.18.2 核心观察](https://github.com/getpaseo/paseo/blob/v0.18.2/packages/server/src/server/agent/finish-subscriptions/index.ts) · [0.19.0 核心观察](https://github.com/getpaseo/paseo/blob/v0.19.0/packages/server/src/server/agent/finish-subscriptions/index.ts) · [通知时间线投影](https://github.com/getpaseo/paseo/blob/v0.19.0/packages/server/src/server/agent/agent-messages/envelope.ts)
- **客户端调用。** 两版 `@getpaseo/client/dist/daemon-client-core.d.ts/.js` 的 `fetchAgentTimeline`、`cancelAgent`、`updateAgent({labels})` 和 `sendAgentMessage` 对应各自的守护进程请求。核心取消接口接收 `agentId`，没有预期 `turnId`，只取消正在运行的回合。Stop 可能暂挂当时的收件队列，新消息可重新打开队列。取消结果也可能被订阅报告成 `agent_errored`。插件已有例子是 `capacity/daemon-migration.ts:37–48` 的更新标签与取消，以及 `answer-escalation/runtime.ts:273–289,330–338` 的轮次监听和同轮时间线读回。 [0.18.2 client](https://github.com/getpaseo/paseo/blob/v0.18.2/packages/client/src/daemon-client-core.ts) · [0.19.0 client](https://github.com/getpaseo/paseo/blob/v0.19.0/packages/client/src/daemon-client-core.ts)
- **0.19.0 队列例外。** `@getpaseo/client` 新增 `listAgentQueue/agentQueue/withdrawAgentQueueItem`，高层 SDK 提供会话的 `queue`；`@getpaseo/protocol/dist/messages.js` 的 `QueuedMessageSenderSchema` 可读到 `sender.kind=agent_notification`、来源和 `event=finished`，撤回请求只针对 `(recipientId, messageId)`。核心会拒绝已派发或不存在的条目。撤回完成通知后，当前通知的观察器将其视为已处理，后续轮次仍可能触发新通知。撤回原始排队提示才会经 `onWithdrawn → finishSubscriptions.withdraw(messageId)` 清理匹配的订阅意图，同一对其他提示的订阅可能仍在。这个护栏不撤回原始提示，也不使用私有订阅文件。 [0.18.2 协议](https://github.com/getpaseo/paseo/blob/v0.18.2/packages/protocol/src/messages.ts) · [0.19.0 协议](https://github.com/getpaseo/paseo/blob/v0.19.0/packages/protocol/src/messages.ts) · [0.19.0 队列映射](https://github.com/getpaseo/paseo/blob/v0.19.0/packages/server/src/server/session/agent-queue-source.ts)

两版核心的 `awaitsDelegates` 能跳过全部空闲、只互相等待的同机环，已有测试覆盖这个情形。一旦检查时仍有运行回合、排队消息或其他可唤醒的工作，间歇性完成通知仍可能使双方交替醒来。远端委派只在对方主机上知道其挂起工作。0.19.0 还会抑制部分「子会话已经显式回报」的重复完成通知。以上是源码判定，#153 的空转轨迹仍需隔离复现。 [0.18.2 核心测试](https://github.com/getpaseo/paseo/blob/v0.18.2/packages/server/src/server/agent/finish-subscriptions/finish-subscriptions.test.ts) · [0.19.0 核心测试](https://github.com/getpaseo/paseo/blob/v0.19.0/packages/server/src/server/agent/finish-subscriptions/finish-subscriptions.test.ts)

## 2. 环的识别

- 定义 `A → B` 为 A 订阅 B，完成通知实际按 `B → A` 投递。若未来核心提供活跃订阅快照，以两条反向活跃边确认为环。现有版本仅记录推断事实。可信的入参和成功回执表示曾发起订阅，最近的双向 `finished` 送达表示两边都收到过报告。任一个单独出现都不足以确认活跃环。
- 兜底提议 `T=5 分钟`、`N=3 个来回`，第 4 个完整来回触发。一个来回指同一对会话各结束一个由对方完成报告单独唤醒的回合，按时间顺序交替发生。用 `(serverId, agentId)` 识别每个端点，用 `turnId`、时间线游标和通知 ID 去重。上线后从新事件计数，重连补读仅接受能按游标和轮次关联的记录。不能确认来源、回合、分页范围或顺序时丢弃该段样本，避免把缺失数据当成空回复。
- 用 `agent.turn.after` 或会话运行状态变化触发有界时间线读取，按对应 `turnId` 取完整轮次，必要时按游标向前找。来源优先用 0.19.0 队列记录或旧行的结构化身份。0.19.0 在候选会话对出现时按预算订阅两端队列，按内核生成的 `paseo-agent-message:<messageId>` 将捕获的队列项关联到时间线，过窗即释放。两版常见的普通 `agent_finished` 行只在可信工具行上解析 Paseo 生成的开头状态行和 `Server:`，再与该主机上的会话地址核对。只靠文本推断的判定用于告警。只看一轮是否由一个对端完成报告启动，遇到人类输入、正常对等消息、心跳、定时、GitHub 事件、权限、实质性工具操作、同轮其他输入或并发委派则重置计数。界面没有 `user_message` 仍须检查其他唤醒来源。
- 双方各轮回复都须为空、全句命中小型「没有新进展」白名单（含单独的破折号），或同一会话连续重复相同的短回复。对首尾空白、换行和简单标点做有限归一化，重复项用短文本上限与内存指纹。使用完成通知的 `<agent-response>` 和时间线完整轮次互证，报告缺少正文且时间线不完整时归为未知。有新长文本、实质工作或真实失败就重置。正文和原始工具参数不入日志。
- 按插件 `server/core/session-roles.ts` 的 `paseo.parent-agent-id`、`paseo.parent-server-id` 与真实会话快照核对父链。已核实的父订子、主订所属子是正常方向，同工作区、同 `need` 与置顶只作辅助。单向重复、父进度报告和父在新任务里正常回复均不构成环。角色冲突、归属不明与跨主机证据不全时只告警。节点按完整地址匹配，不能用标题、短 ID 或工作区名作为唯一键。

## 3. 打断和告警

- **方向。** 父子环优先保留父订子、主订所属子，只处理子订父产生的通知，即丢弃投向子的父会话完成报告。总协调与主会话转达形成环时，两个新调用都显式关闭订阅。有存量空转时优先保护主会话收件方向，候选撤回项为发往总协调的主会话空回复报告；真实完成、阶段变化与权限报告保留。没有明确角色优先级的对等环只告警。
- **0.19.0。** 单独模块复用 `services.daemon.ready()`，能力探测后才走队列 API。首次建议只在本机两端身份、轮次和结构化通知来源都确认的事件中启用自动撤回。实时读回同一条消息仍为 `queued`、类型为 `finished`、方向正确、正文满足规则，且没有混合有效输入，再按确切 ID 撤回一次。只撤回完成通知。遇到 `already_dispatching`、`not_found` 或超时记录结果，等待观察，避免重试和取消其他回合。成功回执代表撤回了这一条，需等待双方实际静默才能报告止转。若已有下一条到达、产生新工作或无法凭队列证据识别，就保留告警供人工处理。
- **0.18.2。** 首版建议保留检测、状态标记与告警，避免把暂停等同于解除订阅。隔离环境可验证最强的共通手段：实时重读低优先方确实在运行同一已证实的空转轮次、无其他输入或待权限，尝试一次 `cancelAgent`，再回读双方状态和后续通知。现有 API 有读取后到执行前的换轮竞态，而且 Stop 可能触发错误报告或暂挂其他消息。若无法证明安全性和止转，正式 0.18.2 保持告警，已建订阅交核心或人工处置。
- **一次告警。** 模块默认关闭，启用后可用只观察模式验证。每个空转事件按无序会话对和首次触发证据去重，串行登记告警与动作意图。持续空转、服务重连、插件重载不重复提醒；静默窗口结束或真实工作恢复后关闭该事件，之后的新环另记。按插件存储约束保存最小去重记录。用 `context.alert` 经 `modules.status` 显示一次，模块关闭撤下提示。记主机与会话标识、计数、时间窗口、触发证据类型、动作与回执。不发会话消息、不播报、不接入 #152 的转发链。会话标签只作可选诊断，本期推荐用模块自身状态标记，免改其他模块消费的角色字段。

## 4. 转达默认关闭订阅

已读回 Mac mini 用户级 `super-agent/SKILL.md` 第 4、10 节。它是总协调技能名。它规定主会话带 `role=main` 和需求标签，幕僚长收件会话是「幕僚长」工作区内带 `role=coordinator` 的未归档会话。只读核对了事故总协调的会话标签 `role=coordinator` 和未归档工作区标签「幕僚长」，标题也命中「【DSH issue 整理与派发】」前缀。现任 #2648 主会话为 `role=main`，前任已标 `role=retired-main`。仓库另有 `ops-host-disk/runtime.ts` 和 `task-overview-registry/access.ts` 的 `role=chief-of-staff` 或标题前缀兼容判定，收件身份仍应根据实际会话与工作区标签核实。

发送端按双方真实身份和用途决定。一端是带 `role=main` 的需求主会话，另一端是经工作区与 `role=coordinator` 核实的总协调，且本次是转达用户决定、确认收到或进度回报时，调用 `send_agent_prompt` 显式给 `notifyOnFinish: false`；有结果写 Issue 或另发一次明确且同样不订阅的回报。双向规则分别写进总协调技能与主会话交接指引，由主会话确定发布人。按用途判断，避免把真正的委派、接班启动、权限或需要完成回执的派发套用转达规则。插件自己发出的通知继续使用现有 `answer-escalation/agent-channel.ts:184–190` 一类 SDK `send` 路径，该路径只送消息，没有创建完成订阅的参数。若以后需要强制覆盖全部原生调用，需核心提供预注册策略或内置调用方默认值。

## 5. 可直接提交给 Paseo 上游的问题

**标题**　双向完成订阅遇到运行或排队时可互相唤醒，需要按订阅取消及投递策略。

**描述**　会话作用域的 `send_agent_prompt` 默认注册完成订阅。A 对 B、B 对 A 各发一条带订阅的请求。若完成时对方仍有队列或活动，双方可能不断从对方收到尚未 settle 的完成回报并开始下一轮。0.18.2 的 #153 报告约 1.5 小时、数百轮空回复。0.19.0 的原生基线待实测。现有空闲等待环的 settle 检测与 0.19.0 的显式回报去重各覆盖部分场景。客户端可 Stop，0.19.0 还可撤回队列项，已投递提示产生的活跃订阅仍缺乏按边管理能力。

**期望行为**　公开经授权的活跃订阅读取和幂等取消接口，以订阅 ID 或带主机的双方地址和原始消息 ID 定位，返回取消、已结束、已派发等结果。注册前识别反向边，允许按父子、调用意图和显式开关保留正常方向，并把实际是否订阅返回给调用方。对跨主机边与重启恢复一致处理。提供面向插件的受限注册前策略和投递前策略，并在时间线保留完成通知的结构化来源与关联轮次。即使双方持续有排队工作，空内容或重复的间歇性回报也不应无限唤醒对端。父子最终完成、错误和权限仍按原有语义投递。此处只保留问题文本，提交上游或修改核心另行确认。

## 6. 测试与双机验收

1. **隔离基线。** 放行后、写修复前，用 Mac mini 的 0.18.2 和 MacBook 的 0.19.0 各跑一次 `tests/daemon-lib.ts` 的 Harness。临时 `PASEO_HOME`、独立回环端口、关闭 relay、显式 `--home`、单独夹具 Provider（`tests/fixtures/provider`）和测试身份。通过 `Harness.connect()`、`mcpSession()` 获取 A、B 自己的会话作用域，在同一新建隔离 daemon 各调用一次真实 `send_agent_prompt`，均显式 `notifyOnFinish:true`。协调首轮阻塞点，确保双向订阅已接受，再释放夹具，让回合只回复固定的「没有新进展」，期间不再补发订阅。覆盖先双方空闲，以及初始活动与已排队条件。设最多 12 个唤醒回合或 90 秒的硬上限，到界限关闭测试 daemon，记录轮次、通知方向、队列状态、回执和时间。
2. **区分核心已能收敛的场景。** 两版都允许「只互等且都空闲」直接 settle。若 0.19.0 基线在真实调用中已停，记录到底收到几条及是否命中显式去重，再对照 0.18.2 的复现时间序列调节夹具顺序。始终无法原生复现时，如实报告版本、顺序和结果。合成事件可以覆盖检测和竞态分支，不能当作该版本已复现原始故障。
3. **同脚本对照。** 换一个全新隔离 home，装候选并启用所审定的模式，复用完全相同的注册与释放顺序。0.19.0 在符合条件且形成可撤回窗口时，读回只撤回指定通知、另一方向正常最终回执仍送达，两会话都空闲，至少 60 秒且跨两个检测周期无新空转回合，只有一条告警和一次动作回执。覆盖队列自然派发抢先、重复事件、重连和未知回执。0.18.2 验证稳定报一次并无消息副作用；另在独立 A/B 上试一次 Stop，实测是否有错误回报、是否继续唤醒、是否误挂其他消息。若未止转，验收记录明确该版只检测。两个版本均再用转达双方显式 `false` 跑预防场景，验证请求都送达且不产生完成回执。
4. **回归。** 用真实 MCP 验证父→子、主→所属子、同工作区子、跨工作区合法委派，以及同时在处理用户输入、心跳、GitHub 通知、正常进度、权限和错误的会话。确认合法完成/权限报告仍能送达。夹具另覆盖跨主机来源缺失、不同会话同名、回合轮换、重启恢复重复、时间线截断和并发撤回。按版本运行 `npm ci --ignore-scripts`、`npm run check`、`npm run check:paseo`、`npm run test:daemon`，正式依赖升级与 vendor 由 #151 管理。记录双机版本、目标提交、命令、退出码、时间和脱敏轨迹。
5. **部署后。** 双机各核对 `.deployment.json`、插件日志、`modules.status` 和控制台告警开关读回。只在验收会话或隔离 daemon 验证业务送达。检测模块的关闭与重启、告警撤下与恢复均有读回。在 #153 汇报实际覆盖项、受限项与临时 daemon 清理结果。方案本身不宣称已复现或已修复。

## 实施边界

插件实现集中在独立模块及其测试、功能地图和用户说明。#151 负责升级依赖，#152 负责通知精简，容量模块仍由对应会话负责。本任务只借用既有只读事实和模块告警机制。若首版加入 0.19.0 队列动作，需在 #151 的兼容依赖可用后接入，并用运行时能力选择保留 0.18.2 路径；更新双方转达指引的归属以本次审查为准。

## 主会话放行记录

模块默认启用。0.19.0 在严格条件下自动撤回，0.18.2 检测和告警。每起事件经升级通知通道向幕僚长发送一条单行告警，并写入模块状态。告警避开空转双方。转达规则原文写入 PR 描述，由消费方更新技能。上游问题留在方案。队列动作在 #155 合并后接入。 [主会话审查](https://github.com/fliggy-travel-ai/paseo-develop-plugin/issues/153#issuecomment-7376226306)
