# 主会话任务概览侧栏：定稿决定

需求单：fliggy-travel-ai/deepseek-harness#2643。本文记录方案雏形 `2643-task-overview-sidebar.md` 和细化 `2643-task-overview-sidebar-refine.md` 之后的最终决定。三份文件冲突时，以本文为准；本文没写的，以细化文档为准；细化文档没写的，以雏形为准。

原型稿：`mockups/task-overview-sidebar-v2.html`。

## 用户决定（2026-12-01）

| 问题 | 决定 |
|---|---|
| 三个新模块默认开关 | 默认开（`defaultEnabled: true`） |
| 声音报警 | 主会话登记的「需要你」卡点并入插件人工待办，用现有语音提醒播报，不另做一套 |
| 进行中的需求 | 不迁移，保持现状；新需求用插件 |
| 线上看板数据 | 不处理 |
| 主会话工作区默认选中「任务概览」 | 桌面版每台设备、每个主会话工作区自动做一次（会展开右侧栏）；手机不自动做；用户改选其他标签后不再改回 |
| 需求阶段条 | 从工作区名解析 ODD 的 11 个阶段词；看板的 10 个阶段键停用；主会话不再登记阶段，`stage` 操作只保留可选的按仓库细分阶段 |
| 兜圈子 | 插件只按确定性信号标“疑似兜圈子”，主会话巡检后用工具登记“兜圈子”或解除 |
| 工单内环节图和回边 | 删除，改用子会话待办清单；没有待办的会话显示“这个会话没有待办清单” |
| 多需求总览 | 不做：不做插件屏幕，也不做 `taskOverview.fleet` |
| DSH 技能 | 改名为 `task-overview-report`，删除旧目录，同一 PR 更新全部引用 |

## 按事实直接定下的问题

- 工具注入：会话打开时满足“有 `role=main`，或在置顶工作区且不是子会话”就注入；执行时用 `context.paseo` 重新读调用方标签并检查；需求键取 `need`，没有时取 `issue`。补标签后要重载插件或重开会话才有工具，在 DSH 技能中写明。
- “doing”显示为“进行中”。

## 范围调整

- 删除雏形第 7.2 节（多需求总览屏幕）和第 8.3 节的 `taskOverview.fleet`、`taskOverview.needs.local`。保留 `taskOverview.events`（复盘读取事件）。
- 工单 5 只做告警模块 `taskOverview.alerts`、人工待办接入和 `machine.json` 区块。

## 工单

| 工单 | 范围 | 依赖 |
|---|---|---|
| 1 契约和推导核心 | `shared/task-overview.ts` 契约与工具输入；纯函数：工单状态推导、会话状态、疑似兜圈子、上下文阈值、事件比较、依赖成环检测和分层布局、ODD 阶段词解析 | 无，先合入需求分支 |
| 2 会话事实采集 | `taskOverview.sessions`：时间线订阅、补读、最后回复、主机间 `sessionFacts` | 1 |
| 3 需求登记与会话工具 | `taskOverview.registry`：三个工具与注入、需求文件、去重与版本、事件、跨主机汇总、`view`/`watch`/`events` RPC、PR 状态 | 1 |
| 4 右侧栏界面 | Explorer 工作区面板、标题栏按钮与一次性默认选中、Command Center 项、拓扑图与列表、任务详情、子会话卡片、窄屏列表 | 1 |
| 5 告警与人工待办 | `taskOverview.alerts`、「需要你」进入人工待办播报、`machine.json` 区块 | 3 |
| 6 插件文档 | `OVERVIEW.md`、`README.md`、`docs/task-overview.md` | 3、4 |
| 7 DSH 技能改写 | 新技能 `task-overview-report`，删除旧技能目录，按细化文档第 2 节改 ODD、复盘技能、`.claude/settings.json`、`context` 脚本 | 3 的工具契约冻结后 |

插件改动（工单 1–6）合成本仓库一个 PR；DSH 改动（工单 7）是 DSH 仓库一个 PR，在插件双机真机验收后合并。
