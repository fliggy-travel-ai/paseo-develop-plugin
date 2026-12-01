# 主会话任务概览侧栏：方案雏形

需求单：fliggy-travel-ai/deepseek-harness#2643。状态：方案雏形，待补充细节和用户决定。

原型稿：第一版 `mockups/task-overview-sidebar.html`（布局已认可）；第二版 `mockups/task-overview-sidebar-v2.html`（按看板的数据模型和状态说法对齐）。

## 1. 目标和结论

「开发自动化」插件在 Paseo 右侧 Explorer 栏为主会话加一个「任务概览」标签，完全替代 DSH 的「开发进展看板」。

- **数据分工**：会话的事实由插件从 Paseo 和 GitHub 确定性采集；需求、工单、依赖和工单与会话的对应由主会话用插件工具登记；工单状态由插件按固定规则推导，主会话只登记规则推不出的“被阻塞、等待、完成”。取消每个需求一个的跟踪子代理。
- **工具**：插件给主会话注入三个会话工具：`task_overview_register`（登记拓扑）、`task_overview_update`（登记状态变化）、`task_overview_get`（读回概览）。只有带 `role=main` 和 `need=<单号>` 标签的会话能写，而且只能写自己标签里的需求。
- **界面**：右侧栏用工作区面板（`addWorkspacePanel`，位置 `explorer`），只在主会话工作区注册标题栏按钮。多需求总览放在插件屏幕「任务总览」，替代看板首页。

## 2. 看板功能清单：去留

“保留”指插件实现同等功能。“改进”指插件改用确定性数据源，不再靠跟踪子代理读日志判断。“删除”给出理由。

| 看板功能 | 去留 | 插件做法或理由 |
|---|---|---|
| 首页按需求分 TODO、进行中、DONE 三栏 | 保留 | 插件屏幕「任务总览」。分栏规则同看板：收尾完成为 DONE；阶段在需求确认、原型、工单分发且没有完成任务为 TODO；其余为进行中。 |
| 需求卡片：阶段条、卡点汇总、实现进度、验收汇总、更新时间 | 保留 | 总览卡片和侧栏头部都显示。更新时间改为“插件采集时间”，不再有“跟踪可能中断”。 |
| 需求阶段流水线（10 个阶段） | 保留 | 阶段定义固定在插件代码中（同 `board/meta.stages`）。阶段状态由主会话登记。 |
| 系统分 part（实现、测试、发布按仓库分开） | 改进 | 不单独登记 part。插件按工单的 `repo` 汇总每个仓库的实现、测试、发布状态。主会话只在需要时按仓库登记阶段。 |
| 阶段退回（rework）计数 | 保留 | 主会话用工具登记退回，插件累计次数。 |
| 工单依赖图（`dependsOn` 分层） | 保留 | 主会话登记依赖，插件分层布局。 |
| 等待边（`waitingOn`），被 2 个以上任务等待的节点金色描边 | 保留 | 规则同看板第 4.4 节。等待边不参与分层。 |
| “没有依赖的任务”网格 | 保留 | 排序同看板：卡点、进行中、等待、未开始、完成。 |
| 工单状态 7 种（未开始、进行中、验证中、评审中、等待、被阻塞、完成） | 改进 | 插件按第 4 节的固定规则推导。主会话只登记被阻塞、等待和完成。 |
| 「需要你：…」「在等你：…」「等依赖：…」等说明行 | 保留 | 写法同看板。待审批权限和待答提问由插件自动生成说明行。 |
| `statusWhy` 证据句 | 改进 | 插件用模板从事实生成，例如“实现会话运行中，最近活动 3 分钟前”。主会话登记时可以覆盖。 |
| 工单内环节图（steps）和回边 | 删除 | 环节靠跟踪子代理读日志切分，成本高且不稳定。改用会话自己的待办清单（Paseo 时间线 `todo` 条目）作为工作项。 |
| 动作数（`turns`） | 删除 | 只是日志行数，不表示进展。看板已不用它判断兜圈子。 |
| 会话泳道：工作项清单与进度 | 改进 | 工作项取自时间线最新的 `todo` 条目，不再要求会话维护 Issue 状态评论。 |
| 会话“现在在做什么” | 改进 | 取进行中待办的 `activeForm`；没有时取最后一轮回复的第一句。 |
| 会话目标（goal） | 改进 | 取会话标题和关联工单名称，不另外登记。 |
| 交接边（handoff、review、return、replace） | 保留 | 主会话登记交接。接替关系也可由插件从父会话标签和同一工单的新旧会话推出，主会话确认。 |
| 生命周期（被接替、已归档画成淡色） | 改进 | 归档、关闭由插件读 Paseo；被接替由主会话登记。 |
| 兜圈子（suspect、looping） | 改进 | 插件只用确定性信号标“疑似兜圈子”（第 4.3 节）。“兜圈子”由主会话登记。不再读日志做语义判断。见待决定问题 1。 |
| 上下文占用和 smart zone 提醒 | 改进 | 插件直接读守护进程的 `lastUsage`，不再跑 `context` 工作区脚本和抓终端文本。 |
| `unknown` 上下文的人工检查（运行时间 + 动作数或日志体积） | 删除 | 动作数和日志体积不再采集。`unknown` 只显示“上下文未知”，按运行时间提示一次。 |
| 卡住（15 分钟无活动且不空闲） | 保留 | 插件按 `lastActivityAt` 判定。 |
| 验收录屏轮次和状态 | 保留 | 主会话登记轮次、结果、原因和证据链接。不再从评论和会话名猜轮号。 |
| 事件流（`ev-<日期>`） | 改进 | 插件比较前后两次推导结果，自动写事件。保存 14 天，供复盘读取。 |
| 交付回报评论通知主会话 | 删除 | 主会话已用 `github_subscribe` 订阅工单 Issue，插件的 GitHub 送达已推送这些评论。 |
| 会话结束、等待用户、权限请求通知主会话 | 删除 | Paseo 的子会话结束通知、插件的人工待办和升级通知已覆盖。 |
| 上下文达到阈值、子会话卡住时通知主会话 | 保留 | 新模块 `taskOverview.alerts` 给主会话发一次消息。同一条件持续时不重复。 |
| 不能确定归属的会话通知主会话 | 改进 | 带 `need` 标签但没有关联工单的会话显示在“未关联任务的子会话”区，主会话按钮可一键补关联。 |
| 数据源状态条（GitHub、Paseo） | 保留 | 显示每台主机的采集结果。另一台主机离线时标“部分数据”。 |
| 声音报警（中文语音、重复间隔、暂停） | 删除 | 插件已有人工待办的语音提醒（晓晓神经语音），权限请求和提问已在其中。标题栏按钮的数字显示「需要你」和「在等你」数量。见待决定问题 5。 |
| 明暗主题 | 保留 | 跟随 Paseo 主题（`PluginHostProps.theme`）。 |
| 手机宽度 | 保留 | `layout.compact` 时默认列表视图，按依赖层次排列（同看板手机列表）。 |
| 复制会话名按钮 | 改进 | 改为“打开会话”，用 `navigation.openAgent` 跳转，跨主机带 `serverId`。 |
| 首页需求的已读记录（`data/users/`） | 删除 | Paseo 是单用户本机应用，不需要按查看者保存已读。 |
| 公开链接分享 | 删除 | 看板是“有链接的人可读”。插件只在本机 Paseo 中显示，减少泄露面。 |

## 3. 数据分工

### 3.1 插件自动采集

| 数据 | 来源 | 说明 |
|---|---|---|
| 属于哪个需求 | 会话标签 `need=<单号>` | ODD 已要求每个会话打这个标签。 |
| 属于哪个工单 | 标签 `issue=<号>` 或 `issue=<仓库>#<号>` | 和工单登记的 Issue 链接匹配后自动关联。主会话可改。 |
| 角色 | 标签 `role=` | 用来推导“评审中”和“验证中”（第 4.1 节）。 |
| 父会话、接替候选 | 标签 `paseo.parent-agent-id`、`paseo.parent-server-id` | 复用 `core/session-roles.ts`。 |
| 状态、归档、后台任务数 | `fetchAgents`：`status`、`archivedAt`、`backgroundWork` | 本机和另一台主机都读。 |
| 待审批和待答提问 | 会话的待处理权限，`kind` 区分 `question` | 权限为“需要你”，提问为“在等你”。 |
| 最后活动时间 | `lastActivityAt` | 卡住判定和“几分钟前”。 |
| 工作项清单 | 时间线最新的 `todo` 条目 | `status` 为 `pending`、`in_progress`、`completed`。取最新一条。 |
| 最后一轮回复 | `agent.turn.after` 后用 `timeline.refetch({ direction: 'tail', limit: 1, wholeTurns: true })` | 只保留第一段，最多 200 字，不保存全文。 |
| 失败的工具调用 | 同一次时间线读取中的 `tool_call`（`status: failed`） | 只用于“疑似兜圈子”，不保存命令内容。 |
| 上下文占用 | `fetchAgents` 的 `lastUsage.contextWindowUsedTokens`、`contextWindowMaxTokens` | 来源记为 `provider`。Codex 没有窗口数字时用 `inputTokens`，记为 `estimate-input`。都没有时为 `unknown`。 |
| 合并请求状态和检查结果 | 插件 GitHub 模块的读取函数和令牌 | 只读主会话登记的合并请求链接。每 5 分钟一次，受现有限速规则约束。 |

### 3.2 主会话登记

| 数据 | 工具 | 理由 |
|---|---|---|
| 需求名称、一句话说明、需求单链接、交付记录链接 | `task_overview_register` | 只有主会话知道范围。 |
| 工单列表：键、名称、说明、仓库、Issue 链接 | `task_overview_register` | 来自 ODD 的工单分发。 |
| 依赖 `dependsOn` | `task_overview_register` | 用户已确认由主会话登记。 |
| 工单和会话的对应（标签不够时） | `task_overview_update` 的 `ticket.link` | 跨工单会话或没打 `issue` 标签的旧会话。 |
| 被阻塞（需要人做什么）、等待（等谁、等什么）、完成 | `task_overview_update` 的 `ticket.state` | 规则推不出外部条件。完成需要主会话验收后判断。 |
| 阶段状态、退回 | `task_overview_update` 的 `stage`、`rework` | 来自 ODD 阶段，不能从会话推出。 |
| 交接和接替 | `task_overview_update` 的 `handoff` | 交付记录中的事实。 |
| 验收录屏轮次 | `task_overview_update` 的 `acceptance` | 轮号只在主会话的记录里可靠。 |
| 兜圈子（确认） | `task_overview_update` 的 `loop` | 主会话巡检子会话时的判断。 |

### 3.3 仍需判断的内容

| 内容 | 谁判断 | 做法 |
|---|---|---|
| 工单状态 | 插件 | 第 4.1 节的固定规则。主会话登记的状态优先。 |
| `statusWhy` | 插件 | 模板生成。主会话登记状态时写的原因优先。 |
| 兜圈子 | 插件（疑似）＋主会话（确认） | 第 4.3 节。 |
| 环节切分 | 取消 | 用会话待办清单代替。 |

### 3.4 成本对比

- 现在：每个需求一个跟踪子代理，每 5 分钟读 GitHub、`paseo ls`、`paseo inspect`、日志增量和上下文脚本，2 小时交接一次。主会话还要守护它（60 分钟复查、重启）。每个需求每天消耗模型额度，并且常因云端断连读不到日志。
- 改后：插件采集不消耗模型额度。主会话在登记拓扑时调用一次工具，每次状态变化调用一次，每次约 1–2K token。插件每 10 秒（面板打开时）或 60 秒（后台）采集一次本机和另一台主机。

## 4. 推导规则

### 4.1 工单状态

只看生命周期为“活动”的关联会话（未归档、未被接替）。按顺序取第一条成立的：

1. 主会话登记了 `blocked`：**被阻塞**，说明行「需要你：<需要人做的事>」。
2. 关联会话有待审批权限（不是提问）：**被阻塞**，说明行「需要你：批准<会话名>的权限请求」。插件的自动批准模块已处理的权限不会停留在这里。
3. 主会话登记了 `waiting`：**等待**，徽标按 `waitingKind` 显示等主会话、在等你、等合并、等依赖、等评审、等接手。
4. 关联会话有待答提问：**等待**，`waitingKind=user`，说明行「在等你：回答<会话名>的提问」。
5. 主会话登记了 `done`：**完成**。
6. 有运行中的 `role=review` 会话，且没有运行中的实现会话：**评审中**。
7. 有运行中的 `role=quality` 会话（测试、CI、录屏），且没有运行中的实现会话：**验证中**。
8. 有运行中的会话：**进行中**。
9. 有关联会话，全部空闲：**等待**，`waitingKind=root`，说明行「等主会话：子会话已结束本轮」。
10. 没有关联会话：**未开始**。上游有未完成的依赖时，说明行「等依赖：<上游名称>」（次要文字色，不计入卡点）。

看板第 4.4 节“智能体自己还在尝试的障碍不是被阻塞”的规则不变：CI 失败、重试推送都按会话的运行状态推导。

### 4.2 会话状态

运行中、空闲、等待（有待处理权限或提问）、卡住（运行中且 15 分钟没有活动）、失败（`status=error`）、已关闭、已归档。生命周期：活动、被接替（主会话登记或接替者的父会话标签指向它）、已归档。被接替和已归档画成淡色，不参与问题汇总。

### 4.3 兜圈子

- 插件只判定“疑似兜圈子”：同一会话最近一轮中，同名工具调用连续失败 3 次且错误文字相同（比较哈希，不保存原文）；或 30 分钟内压缩上下文 2 次以上。
- 主会话巡检后可以用工具登记“兜圈子”或解除。登记后显示主会话写的问题句。
- 插件不读日志全文，不判断“尝试是否收敛”。

### 4.4 上下文占用

阈值同看板第 5.1 节：`smartZoneTokens` 默认 500000，`contextWindowFraction` 默认 0.8。达到时卡片标“接近 smart zone”，`taskOverview.alerts` 给主会话发一次消息，写明会话、数字和来源。占用回到阈值以下后清除记录，下次越过时再发。`unknown` 只显示“上下文未知”，运行超过 45 分钟时提示主会话人工检查一次。

### 4.5 事件

插件每次推导后和上一次结果比较，下面的变化写事件：会话开始、结束、被接替、归档；工单状态变化；阶段状态变化；新的被阻塞和解除；疑似兜圈子和兜圈子的变化；合并请求打开和合并；退回；登记拓扑（一条需求级事件，写新增和删除的工单数）。事件文字用任务名称，不用编号。每个需求最多 500 条，需求收尾后保留 14 天。

## 5. 插件会话工具

### 5.1 注入和权限

- 用 `agent.open.before` 钩子注入，做法同 `providers.quotaTool`。
- 注入条件：会话打开时标签有 `role=main` 和 `need`，或会话在置顶工作区中（标签在创建后才补上的主会话）。见待决定问题 3。
- 每次执行时重新读调用方的标签：没有 `role=main` 或没有 `need` 时返回错误“只有主会话可以登记任务概览”。需求键取自调用方的 `need` 标签，输入中没有需求字段，所以不能写别的需求。
- 接班的主会话带同一个 `need` 标签，可以继续写。每次写入在事件中记录写入的会话编号。
- 总协调会话只读（RPC 和屏幕），不注入写工具。

### 5.2 `task_overview_register`：登记拓扑

```ts
const TicketKey = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,47}$/);
const RegisterInput = z.object({
  title: z.string().min(1).max(30),            // 需求名称，界面显示
  summary: z.string().max(120).optional(),
  specUrl: z.string().url().optional(),        // 需求单链接
  ledgerUrl: z.string().url().optional(),      // 交付记录链接
  tickets: z.array(z.object({
    key: TicketKey,                            // 主会话自定的稳定键，建议用工单 Issue 号
    title: z.string().min(1).max(40),          // 给人读的任务名称，不写编号
    summary: z.string().max(120).optional(),
    repo: z.string().max(60).optional(),
    issueUrl: z.string().url().optional(),
    prUrl: z.string().url().optional(),
    dependsOn: z.array(TicketKey).max(20).default([]),
    sessions: z.array(z.string()).max(20).optional(), // Paseo 会话编号，补充标签关联
  })).max(60),
  removeMissing: z.boolean().default(false),   // true 时删除列表外的工单
  baseRevision: z.number().int().nonnegative().optional(),
});
```

- 按 `key` 新增或更新。`removeMissing=false` 时，列表外的工单保留。
- `dependsOn` 引用不存在的键或形成环时整体拒绝，错误写出环上的任务名称。
- `removeMissing=true` 时必须带 `baseRevision`。仍有活动会话关联的工单不删除，返回提示。
- 返回：新的 `revision`、工单数、依赖数、未关联任务的子会话列表。

### 5.3 `task_overview_update`：登记状态变化

```ts
const UpdateInput = z.object({
  opId: z.string().max(64).optional(),         // 重试时用同一个值，插件去重
  baseRevision: z.number().int().nonnegative().optional(),
  changes: z.array(z.discriminatedUnion('op', [
    z.object({ op: z.literal('ticket.state'), ticket: TicketKey,
      state: z.enum(['blocked', 'waiting', 'done', 'auto']),  // auto = 清除登记，回到推导
      blockedNeeds: z.string().max(80).optional(),
      waitingKind: z.enum(['root', 'user', 'merge', 'dependency', 'review', 'handoff']).optional(),
      waitingFor: z.string().max(80).optional(),
      waitingOn: z.array(TicketKey).max(10).optional(),
      why: z.string().max(120).optional() }),
    z.object({ op: z.literal('ticket.link'), ticket: TicketKey, sessionId: z.string() }),
    z.object({ op: z.literal('ticket.unlink'), ticket: TicketKey, sessionId: z.string() }),
    z.object({ op: z.literal('ticket.pr'), ticket: TicketKey, prUrl: z.string().url() }),
    z.object({ op: z.literal('handoff'), ticket: TicketKey, from: z.string(), to: z.string(),
      kind: z.enum(['handoff', 'review', 'return', 'replace']), note: z.string().max(80).optional() }),
    z.object({ op: z.literal('acceptance'), ticket: TicketKey, round: z.number().int().positive(),
      result: z.enum(['recording', 'pending_review', 'returned', 'passed', 'interrupted']),
      sessionId: z.string().optional(), reason: z.string().max(120).optional(),
      evidence: z.array(z.string().url()).max(10).default([]) }),
    z.object({ op: z.literal('stage'), stage: z.enum(['confirm', 'proto', 'dispatch', 'build', 'test',
      'release', 'accept', 'review', 'retro', 'close']),
      status: z.enum(['pending', 'active', 'done', 'blocked', 'skipped']),
      repo: z.string().optional(), note: z.string().max(80).optional(), url: z.string().url().optional() }),
    z.object({ op: z.literal('rework'), from: z.string(), to: z.string(), note: z.string().max(80) }),
    z.object({ op: z.literal('loop'), sessionId: z.string(),
      level: z.enum(['none', 'looping']), problem: z.string().max(80).optional() }),
  ])).min(1).max(30),
});
```

- `blocked` 必须带 `blockedNeeds`；`waiting` 必须带 `waitingKind` 和 `waitingFor`。缺字段时整批拒绝。
- 每个操作是字段级覆盖，重复执行结果相同。`opId` 在最近 200 条中去重，重复调用直接返回上次结果。
- `baseRevision` 可选。带上而且不一致时拒绝，返回当前版本和概览摘要，主会话重读后重试。
- 同一需求的写入在进程内串行执行，用原子替换写盘。

### 5.4 `task_overview_get`：读回概览

输入：`{ include?: ('sessions' | 'events' | 'context')[], eventsSince?: string }`。返回压缩的 Markdown：阶段、每个工单的状态和说明行、未关联会话、卡点汇总；可选每个会话的上下文数字和来源（主会话派发和续派前抄进简报，替代看板第 5.1 节的读法）、事件列表（复盘用）。

## 6. 存储和跨主机

### 6.1 状态文件

- 位置：`$PASEO_HOME/github-subscriptions/task-overview/needs/<need>.json`，存在主会话所在主机。目录 0700，文件 0600，原子替换写入。
- 内容：`version`、`need`、`revision`、需求字段、`stages`、`rework`、`tickets`（登记字段、状态登记、验收轮次、交接）、`sessionLinks`、`loopMarks`、`alerts`（已通知的条件）、`recentOps`（`opId` 去重）、`events`、`closedAt`。
- 文件损坏时：报错，保留原文件，停止写这个需求，界面显示原因。其他需求不受影响。
- 会话事实（状态、待办、最后回复、上下文）只放内存缓存，按会话的 `updatedAt` 失效，不写盘。插件重启后重新采集。
- 收尾 14 天后删除这个需求的文件。这是插件自己的数据保留期，不属于替用户清理资源。

### 6.2 采集和同步

- 两台主机的主实例都运行 `taskOverview.sessions` 模块，提供只读 RPC `taskOverview.sessionFacts { agentIds }`，返回本机会话的事实。待办和最后回复在本机读时间线，不跨主机传时间线。
- 需求所在主机的 `taskOverview.registry` 汇总：本机直接读；另一台主机用 `core/hosts` 的 `withHost` 调对方的 `taskOverview.sessionFacts`，超时 5 秒，失败时用上次缓存并标“部分数据”。对方插件版本旧、没有这个 RPC 时，退回 `fetchAgents` 的基础字段（状态、标签、上下文），待办和最后回复显示“这台主机未安装新版插件”。
- 主会话通常在 Mac mini。主会话在 MacBook 时，需求文件存在 MacBook，界面从 MacBook 的工作区打开，同样可用。
- 「任务总览」屏幕调 `taskOverview.fleet`：本机需求加上另一台主机 `taskOverview.needs.local` 的结果。

## 7. 界面

### 7.1 右侧栏

- 用 `addWorkspacePanel({ id: 'task-overview', title: '任务概览', icon: 'Network', locations: ['explorer'] })`。主会话独占一个置顶工作区，工作区就对应需求。工作区面板不需要“跟随当前会话”，切到同工作区的子会话标签时内容不变。
- 不用 `addAgentPanel` 的理由：它按会话打开，Explorer 位置下是否跟随当前会话不确定（第 10 节）；用户在主会话工作区查看子会话时，概览应保持不变。
- 只对主会话显示：面板注册是全局的，不能按工作区隐藏。所以只为“有带 `role=main` 和 `need` 标签会话”的工作区注册标题栏按钮（`addHeaderButton` 按工作区注册，做法同心跳气泡）。其他工作区打开面板时显示空状态“这个工作区没有主会话”。
- 入口：标题栏按钮「任务概览」，数字为「需要你」和「在等你」的数量；Command Center 项「打开任务概览」（工作区范围）。
- 内容自上而下：需求头部（名称、实现进度环、采集时间、主机状态）、阶段条、状态计数、卡点列表（「需要你」「在等你」「兜圈子」）、拓扑图或列表、选中任务详情（说明、依赖、被等待、验收录屏、合并请求、负责的子会话卡片）、未关联任务的子会话、最近事件、图例。
- 子会话卡片：名称、角色、模型、主机、状态、最后活动；现在在做；工作项清单和进度（另有几项属于其他任务）；疑似兜圈子或兜圈子提示；上下文占用条（标出 smart zone 阈值）；生命周期（被接替、已归档淡色并写接替者）；待审批时显示「去审批」；按钮「打开会话」。
- 依赖边画法：只能用 React Native 原语。依赖边用 `View` 画直角折线和箭头；等待边用虚线边框。备选是内联 SVG 图标或 `DocumentFrame`，需真机确认（第 10 节）。

### 7.2 多需求总览

- 插件屏幕 `addScreen({ id: 'task-overview', title: '任务总览' })`。入口：「开发自动化」侧栏项的页面切换、Command Center 全局项「打开任务总览」。
- 内容：TODO、进行中、DONE 三栏需求卡片；每张卡片显示阶段条、工单计数、卡点（需要你、在等你）、验收汇总、所在主机、采集时间。点击跳到该主会话的工作区并打开右侧栏。
- 总协调会话用 `scripts/rpc.ts taskOverview.fleet` 读同一份数据，不另建总协调专用视图。

### 7.3 手机和窄窗口

- `layout.compact` 为真时默认列表视图：按依赖层次分批，每行显示状态牌、说明行、依赖和被等待数量（同看板手机列表）。拓扑图仍可切换。
- 右侧栏宽度小于 360 时也用列表视图。
- 手机上 Explorer 栏是否可用、面板是否全屏显示，需真机确认。

## 8. 模块、配置和契约

### 8.1 模块

| 模块 | 运行位置 | 职责 | 默认开关 |
|---|---|---|---|
| `taskOverview.registry` | 主实例，两台主机 | 会话工具、需求文件、推导、事件、界面 RPC 和订阅 | 待用户决定（推荐开） |
| `taskOverview.sessions` | 主实例，两台主机 | 本机会话事实 RPC、`agent.turn.after` 读最后回复和待办 | 待用户决定（推荐开） |
| `taskOverview.alerts` | 主实例，两台主机 | 上下文阈值、子会话卡住时通知主会话 | 待用户决定（推荐开） |

`alerts` 依赖 `registry`，`registry` 在另一台主机没有 `sessions` 时降级运行。

### 8.2 `machine.json` 区块 `taskOverview`

```json
"taskOverview": {
  "activePollSeconds": 10,
  "idlePollSeconds": 60,
  "stuckMinutes": 15,
  "smartZoneTokens": 500000,
  "contextWindowFraction": 0.8,
  "unknownReviewMinutes": 45,
  "loopFailedCalls": 3,
  "retentionDays": 14,
  "toolInjection": "main-or-pinned"
}
```

区块不合法时只停用三个 `taskOverview.*` 模块。默认值写入 `config/machine.example.json`。

### 8.3 RPC 和订阅（`shared/task-overview.ts`）

| 名称 | 类型 | 用途 |
|---|---|---|
| `taskOverview.view { workspaceId }` | RPC | 右侧栏的完整视图 |
| `taskOverview.watch { workspaceId }` | 订阅 | 视图变化时推送；不支持时客户端每 5 秒读 `view` |
| `taskOverview.fleet {}` | RPC，只读 | 多需求总览；加入 `scripts/rpc.ts` 允许列表 |
| `taskOverview.events { need, since? }` | RPC，只读 | 复盘导出事件；加入 `scripts/rpc.ts` 允许列表 |
| `taskOverview.needs.local {}` | RPC，主机间 | 另一台主机汇总需求摘要 |
| `taskOverview.sessionFacts { agentIds }` | RPC，主机间 | 另一台主机读会话事实 |
| `taskOverview.link { workspaceId, ticket, agentId }` | RPC | 界面“补关联”按钮：只发消息请主会话登记，不直接改数据 |

### 8.4 对外消费方变化

- 总协调技能 super-agent：可选改用 `taskOverview.fleet` 巡检卡点；主会话标签 `role=main`、`need` 不变；`rpc.ts` 允许列表多两个只读方法。
- DSH `dev-env-setup` 的 `deploy.sh`：安装方式不变。
- DSH 技能：见第 9 节。

## 9. 迁移和清理顺序

1. **插件交付**：本仓库一个 PR，含三个模块、右侧栏、总览屏幕、文档（`OVERVIEW.md`、`README.md`、`docs/task-overview.md`）、测试。CI 通过后另跑 `npm run check:paseo` 和 `npm run test:daemon`。合并后部署两台主机。
2. **双机真机验收**：按插件验证技能，在 Mac mini 和 MacBook 分别核对：主会话工具注入和写入、子会话在两台主机的状态和待办、上下文数字、待审批变成「需要你」、右侧栏和总览屏幕、手机显示。结果写回需求单。
3. **过渡期**：验收后新开始的需求只用插件。进行中的需求在下一个阶段边界由主会话用工具登记拓扑，然后停掉它的跟踪子代理。过渡期两套并存，互不读写；看板只显示仍有跟踪子代理的需求。目标一周内完成切换。
4. **改 DSH 技能**（DSH 一个 PR）：
   - 改写 `progress-board-report`（是否改名见待决定问题 7）：只写主会话何时调用三个工具、登记哪些字段、怎样读上下文数字。删除跟踪子代理、数据源、日志增量、`ArtifactData` 写入的内容。
   - 删除 `assets/progress-board.html` 和 `scripts/` 下全部脚本与示例数据。
   - `phase-implement.md`：“启动跟踪子代理”改为“用 `task_overview_register` 登记拓扑”。
   - `delegation-routing.md`：标签仍用于插件关联；上下文数字改为从 `task_overview_get` 或 `get_agent_status` 读取。
   - `delivery-ledger.md`：交付回报的通知改为“主会话订阅工单 Issue 后由插件送达”。
   - `phase-close-out.md` 第 12 步：改为“用 `task_overview_update` 把收尾阶段登记为完成”。
   - `retro/SKILL.md`：记录来源中的“progress-board events”改为插件事件（`task_overview_get` 带 `events`）。
   - `.claude/settings.json`：删除 `ArtifactData` 授权；`SendMessage` 只在其他用途仍需要时保留。
5. **清理线上看板**：DSH PR 合并后，经用户确认，删除看板数据（`needs/*` 及其 `items`、`board/meta`），页面改为一行停用说明并指向插件。

## 10. 风险和待真机确认

1. `addWorkspacePanel` 的 `explorer` 位置：`openPanel(id, { workspaceId, location: 'explorer' })` 是否在右侧栏打开为标签；切换工作区后标签是否保留；重开应用后是否恢复。
2. 同一工作区中切到子会话标签时，Explorer 中的工作区面板是否保持不变。
3. `addHeaderButton` 按工作区注册后，按钮数字用 `update` 刷新是否及时；主会话工作区变化时能否移除。
4. 主会话创建后才补 `role=main` 标签时，`agent.open.before` 已执行，工具不会注入。需确认“置顶工作区也注入”的兜底是否覆盖总协调的派发流程，或主会话重开后才拿到工具。
5. 主会话若是云端会话（`cloud-session` Provider），插件会话工具是否经 Paseo MCP 代理出现在云端。
6. 0.18.2 的 `fetchAgents` 是否在本机和经主机路由读另一台主机时都带 `lastUsage.contextWindowUsedTokens`。
7. 时间线 `todo` 条目在各 Provider 的表现：Claude 的待办清单、Codex 的计划更新、Antigravity 等 ACP Provider 的计划、云端会话推送的条目。没有 `todo` 的 Provider 显示“这个会话没有待办清单”。
8. `agent.turn.after` 后读 `wholeTurns` 时间线的耗时；子会话多时是否拖慢守护进程。
9. 客户端只能看到所连主机的会话（`useAgents`）。本方案由服务端汇总，不依赖客户端看另一台主机，但“打开会话”跳到另一台主机需确认 `openAgent` 带 `serverId` 可用。
10. 手机上 Explorer 栏是否存在；不存在时右侧栏入口改为打开插件屏幕。
11. 用 React Native `View` 画折线的性能和清晰度（30 个以上工单）。内联 SVG 图标限制 64 KB，`DocumentFrame` 只接受本机文档地址，两者都要试。
12. 订阅接口在 0.18.2 的断线重连行为；不可用时退回每 5 秒轮询。

## 11. 需要用户决定的问题

1. **兜圈子怎样判断？** 推荐：插件只按确定性信号标“疑似兜圈子”，主会话巡检后登记“兜圈子”。备选：完全取消；或保留一个只做兜圈子判断的跟踪子代理（成本高）。
2. **工单内环节图和回边是否删除？** 推荐：删除，改用子会话的待办清单作为工作项。
3. **会话工具注入给谁？** 推荐：打开时带 `role=main` 标签的会话，加上置顶工作区中的会话；执行时再检查标签。备选：只注入带标签的会话（补标签后要重开会话）。
4. **三个新模块默认开还是关？** 推荐：默认开。插件约束要求新模块默认关，除非用户决定开；关闭时两台主机都要改 `machine.json`。
5. **看板的声音报警是否删除？** 推荐：删除，依靠人工待办的语音提醒和标题栏按钮数字。备选：主会话登记的「需要你」也进入人工待办并播报。
6. **多需求总览放哪里？** 推荐：插件屏幕「任务总览」，总协调会话读同一个 RPC。备选：不做屏幕，只给总协调会话 RPC。
7. **DSH 技能是否改名？** 推荐：改名为 `task-overview-report`，删除旧目录，同一 PR 更新全部引用。备选：保留 `progress-board-report` 名称，只改内容。
8. **进行中的需求怎样切换？** 推荐：插件双机验收后，新需求只用插件；进行中的需求在下一个阶段边界切换，一周内完成。备选：验收后立即全部切换。
9. **线上看板数据怎样处理？** 推荐：DSH PR 合并后删除全部数据，页面留一行停用说明。备选：保留只读一个月再删除。
10. **“doing”显示为“进行中”还是“实现中”？** 看板页面显示“实现中”。推荐：“进行中”，因为调研、运维类工单也用这个状态。
11. **需求阶段由谁登记？** 推荐：主会话用工具登记看板的 10 个阶段。总协调的工作区前缀阶段词不变，两者暂不合并。
