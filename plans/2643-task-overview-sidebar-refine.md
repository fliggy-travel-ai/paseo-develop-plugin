# 主会话任务概览侧栏：方案细化与查证

需求单：fliggy-travel-ai/deepseek-harness#2643。本文细化 `plans/2643-task-overview-sidebar.md`（下称“雏形”），不改雏形本身。

查证依据：

- Paseo 源码：GitHub 公开仓库 getpaseo/paseo，标签 v0.18.2（提交 7762ce0，“chore(release): cut 0.18.2”）。下文的 Paseo 路径相对于该仓库根目录。
- 插件源码：本仓库 `paseo-github-subscriptions/`，下文简写为 `插件/`。
- DSH 技能：deepseek-harness 仓库。`ODD/` 指 `.agents/skills/orchestrate-dsh-delivery/`，`PBR/` 指 `.agents/skills/progress-board-report/`。`SA` 指用户级 super-agent 技能的 `SKILL.md`。

结论分三类：

- **可行**：源码确认可行。
- **不可行**：源码确认不可行，需要改方案。
- **需真机**：源码只能确认一部分，其余要在真机上确认。

## 1. 查证结果表

| # | 风险点 | 结论 | 源码位置 | 对方案的影响和改法 |
|---|---|---|---|---|
| 1 | `explorer` 位置的工作区面板：能否在右侧栏打开为标签；切换工作区后是否保留；重开应用后是否恢复 | **可行** | `packages/app/src/plugins/navigation.ts:14-21`（`location: 'explorer'` 时先 `showExplorerSidebar(serverId:workspaceId)` 再放进 Explorer 窗格）<br>`packages/app/src/stores/workspace-layout-store.ts:1360-1369`（展开 Explorer）<br>`:2327-2329`（布局用 zustand persist 保存，键名 `workspace-layout-state`，存在 AsyncStorage）<br>`packages/app/src/stores/workspace-layout-storage.ts:61-68,83-91`（插件标签和窗格的 `focusedTabId`、`hidden` 都会保存）<br>`packages/app/src/plugins/workspace-panels/locations.ts:53-54`（插件还没加载时，已保存的标签仍留在原位） | Explorer 的布局按“主机:工作区”分别保存。每个工作区有自己的 Explorer 窗格和标签，切换工作区互不影响，重启应用后恢复。默认标签只有「文件」和「变更」，Explorer 默认收起（`packages/app/src/stores/workspace-layout-actions.ts:1335-1357`）。雏形第 7.1 节不用改。 |
| 2 | 同一工作区中切到子会话标签时，Explorer 里的工作区面板是否不变 | **可行** | `packages/app/src/plugins/navigation.ts:31-47`（工作区面板的目标没有 `agentId`；Agent 面板的目标固定为打开时的 `agentId`）<br>`workspace-layout-store.ts:491-508`（焦点始终留在主窗格，不进 Explorer） | 工作区面板和主窗格的会话标签互相独立，切换会话不影响它。附带确认雏形第 7.1 节不用 `addAgentPanel` 是对的：Agent 面板绑定打开时的会话，不跟随当前会话。 |
| 3 | `addHeaderButton` 能否按工作区注册、`update` 是否及时、能否移除 | **可行**，有一个限制 | `packages/plugin/src/client/buttons.ts:41-51`（注册时必须带 `workspaceId`；`update` 原地更新；`remove` 可重复调用）<br>`packages/app/src/plugins/buttons/model.ts:167,170-187`（`update` 立即通知界面；只在 `workspaceId` 相同的工作区头部显示）<br>`packages/app/src/plugins/buttons/view.tsx:613-615`（窄窗口或宽度小于 1100 时只直接显示 1 个插件按钮，其余收进“更多”菜单） | 可以只给主会话工作区注册，数字用 `update({ label })` 刷新，工作区不再是主会话工作区时调用 `remove()`。限制：同一工作区有其他插件的头部按钮时，本按钮在窄窗口可能被收进“更多”，数字看不到。**更正雏形**：心跳气泡用的是 `addComposerPill`（`插件/client/heartbeats/pills.ts:42`），不是 `addHeaderButton`；本仓库还没有用过 `addHeaderButton`。两者的注册和更新接口相同，做法可以照搬。 |
| 4 | 主会话创建后才补 `role=main` 标签时，工具是否会注入 | **不可行（按雏形做法）** | `packages/plugin/src/server/lifecycle.ts:127-150,272`（`agent.open.before` 只在会话打开时运行）<br>`packages/server/src/server/plugins/session-attachments.ts:55-58,129-136`（`refresh` 只对实例变化了的插件重跑 open）<br>`packages/server/src/server/agent/agent-manager.ts:1152-1158`；`packages/server/src/server/bootstrap.ts:1657`（每次 MCP 请求都会 refresh，但插件没重启时不重跑）<br>`packages/plugin/src/server/agent-tools.ts:5-9` 与 `lifecycle.ts:114-125`（工具执行时拿到的 `agent` 没有 `labels`） | 会话打开后才补标签，工具要等到下面两种情况之一才会出现：插件重载（新实例会对所有会话重跑 open，`agentFacts` 取当时的标签），或会话重开。**改法**：① 注入条件放宽为“`labels.role === 'main'`，或者是置顶工作区里的主会话（复用 `isMainSession` 并传 `lookup`）”。② 执行时用 `context.paseo` 重新读调用方的标签。`AgentToolContext.agent` 没有标签，不能直接用。③ 需求键取 `labels.need`，没有时取 `labels.issue`：容量迁移建的新主会话只带 `issue`（`插件/server/modules/capacity/daemon-migration.ts:65-67`），容量模块也按 `need || issue` 判定（`插件/server/modules/capacity/index.ts:143`）。 |
| 5 | 主会话是云端会话（cloud-session Provider）时能否用插件工具 | **需真机**（源码有通路） | `插件/server/cloud-session/index.ts:337-341`（打开会话时记下 Paseo 本机 MCP 地址）<br>`:450-460`、`:487`（`forwardMcp` 把云端的 MCP 请求转发给本机 Paseo MCP）<br>`packages/server/src/server/bootstrap.ts:1655-1665`（Paseo MCP 按调用方会话列出插件工具） | 云端主会话经 `forwardMcp` 访问本机 Paseo MCP，工具列表按会话现算，所以插件工具在通路上可达。需真机确认三点：云端是否只在启动时读一次工具列表；问题 4 的“打开时注入”对云端会话是否成立；超时是否够用。云端会话的时间线只推 `user_message`、`assistant_message`、`reasoning`、`tool_call`（`插件/server/cloud-session/index.ts:418`），**没有 `todo` 条目**，侧栏的工作项清单显示“这个会话没有待办清单”。DSH 文档确认主会话可以是云端会话（`ODD/references/delivery-ledger.md:15,148`、`delegation-routing.md:52`、SA:24），所以这一条必须验。 |
| 6 | `fetchAgents` 在本机和跨主机时是否都带上下文用量 | **可行**，有两个限制 | `packages/protocol/src/messages.ts:520-527,997`（快照字段 `lastUsage` 含 `contextWindowUsedTokens`、`contextWindowMaxTokens`）<br>`packages/server/src/server/agent/agent-manager.ts:5761-5763,5943-5948`（只在 `usage_updated` 和本轮结束时更新）<br>`agent-manager.ts:2715`（从存储恢复的会话 `lastUsage: undefined`）<br>上报上下文用量的 Provider：`providers/claude/agent.ts:2535`、`codex-app-server-agent.ts:1143`、`acp-agent.ts:3945`、opencode | 跨主机读取用的是同一份快照结构，字段相同。限制一：`lastUsage` 只在内存中，守护进程重启后，空闲会话在下一轮之前显示“上下文未知”。限制二：**快照没有 `lastActivityAt` 字段**（`messages.ts:984-1027`），只有 `updatedAt`、`lastUserMessageAt`、`activeTurn.startedAt`、`attentionTimestamp`。`updatedAt` 只在生命周期变化时更新（`agent-manager.ts:1273-1278` 及调用点），不随每条输出更新，不能用来判定“15 分钟无活动”。**改法**：见第 8 条，用时间线订阅记录最后活动时间。 |
| 7 | 各 Provider 时间线 `todo` 条目的来源 | **可行**，各 Provider 字段不同 | 结构：`packages/protocol/src/agent-types.ts:408-414,435`（`text`、`completed`，可选 `id`、`status`、`activeForm`）<br>Claude：`providers/claude/task-state.ts:78-107,120-130`（`TodoWrite` 和 `TaskCreate`/`TaskUpdate`/`TaskList` 合成完整快照，带 `status` 和 `activeForm`）<br>Codex：`codex-app-server-agent.ts:1190-1207`（计划更新转成 `todo`，有 `status`，没有 `activeForm`）<br>ACP（Antigravity 等）：`acp-agent.ts:4416-4424`（只有 `text` 和 `completed`，丢掉了 `in_progress`）<br>opencode、omp 另有映射 | 每条 `todo` 都是完整快照，取最新一条即可。“现在在做”：Claude 取 `in_progress` 项的 `activeForm`；Codex 取 `in_progress` 项的 `text`；ACP 没有进行中状态，取第一条未完成项并标“推测”。云端会话没有 `todo`（见第 5 条）。**注意**：最新 `todo` 不一定在最后一轮里，只读最后一轮会漏，见第 8 条。 |
| 8 | `agent.turn.after` 后用 `wholeTurns` 读时间线的成本 | **可行但不推荐**，改用订阅 | `packages/plugin/src/server/lifecycle.ts:159-167`（事件不带历史；读之前新一轮已开始时结果为空）<br>`packages/server/src/server/agent/agent-timeline-store.ts:30,105-140`（时间线在内存中）<br>`timeline-projection.ts:471,481-490`（`wholeTurns` 向前扩到整轮开头）<br>`packages/client/src/index.ts:357-374`（`timeline.subscribe` 推送实时事件，重连后先收到 `subscription_restored`） | 内存读取本身便宜，但一轮的工具调用多时，整轮数据经 WebSocket 传输体积大；最新 `todo` 不在最后一轮时会漏；新一轮开始得快时结果为空。**改法**：`taskOverview.sessions` 对本机被跟踪的活动会话用 `timeline.subscribe`，收到任何事件就更新最后活动时间，收到 `todo` 就替换缓存，收到 `tool_call`（`failed`）就累计失败哈希。插件启动、出现 `subscription_restored` 或 `replacement` 时，从尾部向前分页补读，最多 3 页，找到最近的 `todo` 就停。最后一轮回复只在 `agent.turn.after` 时读尾部 1 页，不带 `wholeTurns`。 |
| 9 | `openAgent` 能否跳到另一台主机的会话 | **需真机**（接口支持） | `packages/plugin/src/client/contracts.ts:50-63,66-77`（`navigation.openAgent({ agentId, serverId, focusHost })`；旧客户端上 `navigation` 可能不存在）<br>`插件/client/dashboard.tsx:752` 已在用 | 接口支持 `serverId`。需真机确认：客户端没有配置另一台主机时会怎样。按钮在 `navigation` 不存在时隐藏，同时检查 `supportsFocusHost`。 |
| 10 | 手机上 Explorer 栏是否存在 | **可行**，需真机看布局 | `packages/app/src/mobile-panels/model.ts:25-34`（手机有 `file-explorer` 面板，在右侧）<br>`packages/app/src/workspace-tabs/navigation.ts:13-18`（窄布局打开 Explorer 里的标签时，会滑到右侧面板）<br>`screens/workspace/workspace-explorer-toggle.tsx:115-128`（窄布局有 Explorer 开关） | 手机上 Explorer 是右侧滑入的整屏面板，插件标签放在里面。雏形第 7.3 节的退路（改开插件屏幕）可以删除。注意：在手机上调用 `openPanel` 会直接滑到 Explorer，打断用户（见第 13 条）。 |
| 11 | 用 React Native 画依赖边；有没有图形或 SVG 组件 | **只能用 `View`** | `packages/app/src/plugins/evaluate.ts:608-632`（插件只能引入 react、react-native、zod、@tanstack/react-query、`@getpaseo/plugin*`，**没有 react-native-svg**）<br>`packages/plugin/src/client/ui.ts:59-62,188-193`（UI 套件有 `Icon`、`DocumentFrame`、`ScrollView`、`FlatList`、`Markdown` 等，没有图形组件）<br>`packages/plugin/src/icons.ts:1-33`（内联 SVG 限 64 KB，只能按正方形 `size` 和单色 `color` 画）<br>`packages/app/src/file-panels/document-frame/index.web.tsx:20-41`（桌面版 `DocumentFrame` 只接受 `blob:` 地址，iframe 沙箱为空，不能交互） | 依赖边用绝对定位的 `View` 画直角折线和箭头。等待边用 `borderStyle: 'dashed'`。不要用 SVG 图标：它是正方形单色图标，不能按节点做点击。不要用 `DocumentFrame`：只能显示，不能点节点。30 个以上工单时默认用列表视图，拓扑图分层后按层虚拟化（`FlatList`）。性能需真机确认。 |
| 12 | 订阅接口的断线重连 | **可行** | `packages/plugin/src/client/contracts.ts:273-283`（Paseo 在重连后自动重新订阅；插件停止时释放）<br>`packages/plugin/src/server/contracts.ts:50-60`（服务端 `handle` 订阅；`signal` 在断开时中止）<br>`packages/plugin/src/rpc.ts:68-125`（`defineSubscription`） | 服务端在每次订阅开始时先推一份完整视图，之后推变化，这样重连后不会缺数据。不需要“每 5 秒轮询”这条退路。本仓库现在的客户端还在用轮询（`插件/client/store.ts:12` 的注释写着“兼容 0.15.x”）。新功能直接用订阅；旧功能是否改为订阅，不在本需求范围内。 |
| 13 | 主会话工作区打开右侧栏时，默认显示「任务概览」而不是「文件」或「变更」 | **可行，有副作用**；不改 Paseo 的推荐做法见第 1.1 节 | 见第 1.1 节 | 见第 1.1 节 |

### 1.1 第 13 条详细结论

**(1) 选中状态怎样保存**

- 按工作区保存。键是 `主机 serverId:工作区 workspaceId`（`packages/app/src/plugins/navigation.ts:17`）。
- 每个工作区的布局 `layoutByWorkspace[key]` 中有一个 Explorer 窗格。窗格保存 `tabIds`、`focusedTabId`（当前标签）、`hidden`（是否收起）（`workspace-layout-storage.ts:83-91`）。
- 不按会话保存，也不是全局保存。
- 布局由 zustand persist 写入 AsyncStorage，键名 `workspace-layout-state`（`workspace-layout-store.ts:1094,2327-2329`）。Electron 和网页版存在浏览器存储，手机存在应用本地存储。所以重启应用后恢复，但**每台设备的客户端各存一份**，不随主机同步。

**(2) 插件调用 `client.openPanel(id, { workspaceId, location: 'explorer' })` 的行为**

- **会展开 Explorer**。桌面版先 `showExplorerSidebar`，把 `hidden` 设为 false（`navigation.ts:14-21`、`workspace-layout-store.ts:1360-1369`）。之后 `revealWorkspaceTab` → `focusTab` 再次确认展开，并选中该标签（`workspace-tabs/navigation.ts:5-19`、`workspace-layout-store.ts:1545-1557`）。
- **手机上会滑到 Explorer 面板**（`showMobileFileExplorer`，`workspace-tabs/navigation.ts:14-15`），打断用户。
- **不抢键盘焦点**：
  - 布局的 `focusedPaneId` 被强制留在主窗格（`workspace-layout-store.ts:491-508,1257`）。
  - `focusRequest` 只有会话面板和终端会读（`panels/agent-panel.tsx:814`），插件标签不会抢走输入框焦点。
  - 但 `focusTab` 会关闭盖在这个工作区上的弹层（`dismissSheets`，`:1567`）。
- **会切换页面**：调用链 `navigateToWorkspace` 最后执行 `navigateToRoute`（`stores/navigation-active-workspace-store/navigation.ts:110-112`）。用户正在看别的工作区时调用，会把页面切到目标工作区。
- **会记为当前标签并保存**：`focusedTabId` 被设为插件标签。插件标签的编号是固定的（`plugin_workspace_<插件>_<面板>`），重复调用会复用同一个标签，不会重复新建。
- **用 Paseo 自带按钮收起再打开后仍显示它**：自带开关只改 `hidden`（`workspace-tabs/explorer-sidebar.ts:69-81`），不改 `focusedTabId`。

**(3) 不改 Paseo 本体的做法（推荐）**

插件客户端没有读取“当前工作区”的接口（`packages/plugin/src/client` 中没有这类导出）。所以要借一个“只在当前显示的工作区里挂载”的组件作为触发点。

- **触发点**：主会话工作区的标题栏按钮「任务概览」用组件形式的 `icon`（`ComponentType<PluginButtonIconProps>`，`buttons.ts:10-14`，属性里有 `workspaceId`）。标题栏按钮只在当前显示的工作区头部挂载（`workspace-screen.tsx:3276-3279`，`buttons/model.ts:170-187`）。图标组件挂载时，在 `useEffect` 中判断一次。这时用户正在看这个工作区，`navigateToRoute` 不会切页面。
- **条件**，全部成立才调用：
  - `layout.compact === false`（手机上不自动打开，避免滑屏）。
  - 这个工作区是主会话工作区，并且已有登记的需求。
  - 这个工作区还没有做过“默认选中”：本次客户端内存中有一个已处理集合；服务端需求文件里有一个按工作区记录的标志 `explorerDefaultedAt`。
- **只做一次**：调用后立即写两处标志。之后由 Paseo 保存的 `focusedTabId` 保持选中；用户改选「文件」时不再改回。
- **不能用的触发点**：
  - 工作区行徽标：在侧栏为每个工作区都挂载，调用会切换页面。
  - Command Center：要用户操作，不是自动的。
- **副作用和限制**：
  - 第一次触发时 Explorer 会自动展开，因为没有“只选中不展开”的接口。这一点要向用户说明，见第 4 节新增问题 B。
  - 窄窗口时按钮可能被收进“更多”，图标不挂载，这次就不会触发。下次在宽窗口里会触发。
  - 每台设备的客户端各触发一次。
- **手动入口**：按钮的点击动作同样调用 `openPanel`，用户随时一键切到「任务概览」。

**(4) 改 Paseo 本体的最小插槽（仅作为给用户的备选，不建议做）**

在 `PluginClientOpenPanelOptions` 增加 `reveal?: boolean`。`reveal: false` 时只把插件标签放进 Explorer 并设为 `focusedTabId`，不展开，不切页面，不滑屏。再加一个可选的面板注册字段 `defaultFor?(workspace): boolean`，在 Explorer 窗格第一次创建时（`createDefaultExplorerSidebarTabs`）把插件标签设为默认。

这需要改 Paseo 本体，违反“只用公开插件接口、不改 Paseo 本体”的约束。只在用户不接受第 (3) 种做法的副作用时，作为上游提议考虑。

## 2. DSH 消费方补充（雏形第 9 节漏掉的引用和行为依赖）

| # | 位置 | 现状 | 建议改法 |
|---|---|---|---|
| 1 | `ODD/references/delegation-routing.md:97` | 需求名取看板中需求的 `title` | 改为取任务概览登记的名称，或取需求 Issue 标题 |
| 2 | `ODD/references/delegation-routing.md:105` | 写明“标签供看板发现”。`role` 取值没有列举；看板文档列的是 `module`、`quality`、`delivery`、`review`、`ui`、`scheme`（`PBR/SKILL.md:396`），没有 `implement` | 列出 `role` 的取值，并写明插件的推导：`review` 推出“评审中”，`quality` 推出“验证中”，`module`、`ui`、`scheme`、`delivery` 算实现会话。另外规定用户直接开的主会话要自己补 `role=main` 和 `need`，这时总协调不会替它打（结合第 1 节第 4 条：补标签后要重载插件或重开会话才拿到工具） |
| 3 | `ODD/references/delegation-routing.md:115,117` | `:115` 写用 `get_agent_status` 读 `contextWindowUsedTokens`，`:117` 写从看板第 5.1 节抄，两句矛盾 | 统一为 `task_overview_get`（带 `context`），退路是 `get_agent_status`。看板第 5.1 节的阈值规则（`PBR/SKILL.md:485-501`：500k、窗口 0.8、`unknown` 的 45 分钟规则）要迁到 ODD，否则会丢 |
| 4 | `ODD/references/delivery-ledger.md:15` | 工作区基线要求有看板依赖的 `context` 脚本；原文含个人路径和工程编号 | 删除这项要求，个人路径改为占位描述 |
| 5 | DSH 根目录 `paseo.json:3-4`、`scripts/paseo-agent-context.mjs`（及其 `.d.mts`、`.spec.ts`），`scripts/fork-ci-run.spec.ts:1257` 拿该 spec 文件名作样例 | `context` 工作区脚本只有看板在用 | 插件改读 `lastUsage` 后，删除脚本和 `paseo.json` 条目，同时改 `fork-ci-run.spec.ts` 的样例名。也可以先保留并注明“只作人工排查”，下次清理时删除 |
| 6 | `ODD/references/delivery-ledger.md:148` | 末句写跟踪子代理通知交付回报 | `supervision.md:9` 已要求派发时用 `github_subscribe` 订阅需求 Issue 和工单 Issue，删掉末句即可。补一句：插件只把 GitHub 事件送给同一主机上的会话；云端主会话或跨主机时收不到推送，用 `watch_delivery.py --issue` 兜底 |
| 7 | `PBR/SKILL.md:177,520` | 要求子会话维护 Issue 状态评论（首行 `<!-- progress-board:status -->`），只有跟踪子代理读它 | 随技能一起删除。ODD 的简报规则和 `check_brief_stops.py` 不依赖它，删除安全。子会话简报模板里如有这句也要删 |
| 8 | `ODD/SKILL.md:12-14`、`set_stage.py:34`、SA:26 | ODD 有 11 个阶段词（问题核实、方案待确认、开发中、验证中、生产部署、最终验收、复盘待审、复盘意见实施、复盘合并中、已完成、暂停），主会话用 `set_stage.py` 写进工作区名：`<单号>【阶段】<需求名>`。看板用 10 个阶段键，两者没有映射。前缀由谁改也有冲突：`ODD/SKILL.md:14` 说总协调不改，SA:26 说总协调巡检时改 | 插件**直接从工作区名解析 ODD 阶段词**。这是确定性数据，主会话不用另外登记，见第 4 节问题 11。前缀负责人以 `set_stage.py` 为准，SA:26 改为只读 |
| 9 | `PBR/SKILL.md` 第 5 节、`:427`、`:170`、第 3.1 节、第 4.4.1 节、`:375-384` | 跟踪子代理还做这些事：兜圈子判断、15 分钟卡住、归属不明的会话通知、验收录屏轮次、按清理记录推出收尾的 5 个环节、被阻塞或等用户的判定 | 前五项雏形已有去处。“收尾 5 个环节”雏形没写：建议删除，收尾只看 `set_stage.py` 写的“已完成”和 `closeout=done` 标签（SA 中的插件收尾事件）。`watch_delivery.py` 的 STALLED、IDLE、REPORTED_UNPUSHED（`supervision.md:11`）与插件的卡住判定重叠，在 DSH PR 中写明“以插件为主、脚本兜底”，或者删除重复的一方 |
| 10 | `ODD/references/supervision.md:23` | `send_later` 用于给 `watch_delivery` 兜底，和跟踪子代理无关 | 保留，不要误删 |
| 11 | `.claude/settings.json:6-7` | `ArtifactData`、`SendMessage` 授权 | 仓库里只有 `PBR/SKILL.md:97` 用到 `SendMessage`，两项都可以删除 |
| 12 | SA:31、SA:49 | 总协调有自己的本地总览页，不读看板；只用 `rpc.ts` 的 `capacity.snapshot`、`capacity.clear-review`、`dispatch.finalize` 和只读快照 | 雏形第 8.4 节“可选改用 `taskOverview.fleet`”成立。如果做插件屏幕「任务总览」，要决定总协调的本地总览页是否改读 `taskOverview.fleet`（第 4 节问题 6） |

## 3. 插件现有能力核对

| 雏形引用的能力 | 是否存在 | 位置 | 说明 |
|---|---|---|---|
| `providers.quotaTool` 的工具注入做法 | 存在 | `插件/server/modules/providers-quota-tool/index.ts:72-99` | `agent.open.before` 中跳过 `purpose === 'history'`，按名字去重后追加。这个模块给**所有**会话注入；任务概览要加注入条件（第 1 节第 4 条） |
| `core/hosts` 的 `withHost` | 存在 | `插件/server/core/hosts.ts:151`（`withHost`）、`:178`（`invokePlugin`，默认 5 秒超时）、`:49`（`HostRouter`） | 跨主机调用另一台主机的插件 RPC 直接用 `invokePlugin`，用法同额度工具（`providers-quota-tool/index.ts:58-63`） |
| 心跳气泡按工作区注册标题栏按钮 | **说法不准确** | `插件/client/heartbeats/pills.ts:42`、`插件/client/pills.ts:34` | 心跳和订阅数用的是 `addComposerPill`（输入框气泡，按会话注册）。仓库里没有用过 `addHeaderButton`。两者的注册和更新接口相同，可以照搬 |
| 人工待办的语音提醒 | 存在 | `插件/server/presence.ts:10,30,50`、`插件/server/speech.ts` | 在「问答」模块（presence）中，播报待答提问，有冷却时间。主会话登记的“需要你”如要播报，要接到这里（问题 5） |
| GitHub 模块读取函数与限速 | 存在，需要小改 | `插件/server/core/services.ts:145`（`services.github()` 返回 GitHub 运行时）<br>`插件/server/runtime.ts:141`（`read(target, resource, page)` 是公开方法）<br>`插件/server/github/source.ts:19,194`（资源 `issue`、`comments`、`reviews`、`actions`、`checks`）<br>`插件/server/github/client.ts:73-117`（记录剩余额度；限速时暂停） | 可以直接用 `services.github().read('owner/repo#号', 'checks')` 读合并请求状态和检查。读取和送达轮询共用同一份令牌和限速状态。每 5 分钟读一次 PR 时，要在 `rate.remaining` 偏低时跳过 |
| `scripts/rpc.ts` 允许列表 | 存在 | `插件/scripts/rpc-lib.ts:4-10` | 列表在 `rpc-lib.ts`，不在 `rpc.ts`。加 `taskOverview.fleet`、`taskOverview.events` 两项 |
| `core/session-roles.ts` 的父会话、主会话判定 | 存在 | `插件/server/core/session-roles.ts:26-79` | **插件里“主会话”按置顶工作区判定（`isMainSession`），不看 `role=main` 标签**；`role=main` 只有收尾模块和容量模块在用（`dispatch-finalize/index.ts:68,107`、`capacity/index.ts:143`）。任务概览要写明两套判定怎样合并：建议“有 `role=main` 标签”或“`isMainSession` 为真”都算 |
| 订阅（`defineSubscription`） | SDK 有，仓库未用 | `插件/client/store.ts:12` | 现有客户端用定时快照。任务概览可以第一个用订阅 |
| 父会话标签 `paseo.parent-agent-id` | 存在 | `插件/server/core/session-roles.ts:79` `parentLink` | 接替候选可以复用 |

## 4. 决定问题修正

| 雏形问题 | 修正后的推荐 | 是否要问用户 |
|---|---|---|
| 1 兜圈子怎样判断 | 不变：插件只标“疑似”，主会话登记“兜圈子”。疑似信号改为从时间线订阅中累计（第 1 节第 8 条），不靠 `wholeTurns` | 要问 |
| 2 环节图是否删除 | 不变：删除，用会话待办清单代替。补充：云端会话没有待办清单，ACP 会话没有“进行中”状态 | 要问（影响用户看到的内容） |
| 3 工具注入给谁 | 源码已定下做法：打开时满足“`role=main`，或在置顶工作区且不是子会话”就注入；执行时重新读标签；需求键取 `need`，没有时取 `issue`。“只注入带标签的会话”的备选不可行：补标签后要重载插件或重开会话才有工具 | **可直接定，不必问用户** |
| 4 新模块默认开关 | 不变：推荐默认开 | 要问（插件约束要求由用户决定） |
| 5 声音报警是否删除 | 不变 | 要问 |
| 6 多需求总览放哪里 | 不变，补充：总协调已有自己的本地总览页（SA:31）。可以加选项“插件屏幕加上总协调页面改读 `taskOverview.fleet`” | 要问 |
| 7 DSH 技能是否改名 | 不变 | 要问 |
| 8 进行中的需求怎样切换 | 不变 | 要问 |
| 9 线上看板数据怎样处理 | 不变 | 要问（涉及删除数据，按约束保留人工决定） |
| 10 “doing”显示为什么 | “进行中” | **可直接定，不必问用户**（只是文案，不影响数据） |
| 11 需求阶段由谁登记 | **改推荐**：阶段条直接用 ODD 的 11 个阶段词，从工作区名解析（`set_stage.py` 写入）。主会话不再登记阶段，`stage` 操作只保留“按仓库登记的细分阶段”（可选）。看板的 10 个阶段键停用 | 要问（阶段条从 10 段变为 11 段，用户能看到） |
| **新增 A**：主会话是云端会话时怎样登记 | 推荐：先真机验证经 `forwardMcp` 调插件工具（第 1 节第 5 条）。不通时由同需求、在 Mac 上的会话代为登记：放宽为“同一 `need` 的 `role=main` 或 `role=delivery`”。另一个备选是只读，不登记 | 真机结果出来后再问 |
| **新增 B**：主会话工作区第一次显示时，是否自动展开右侧栏并选中「任务概览」 | 推荐：桌面版每台设备每个主会话工作区只自动做一次（会展开右侧栏），手机不自动做。备选：不自动做，只靠标题栏按钮一键打开 | 要问 |

## 5. 工单拆分建议

估算总工作量约 11–14 人日。按下面 7 张工单分三条线并行，日历时间约 5–6 天。

| 工单 | 范围 | 依赖 | 验收方式 |
|---|---|---|---|
| T1 契约和推导核心 | `shared/task-overview.ts`：RPC 与订阅契约、视图结构、工具输入 zod；纯函数：工单状态推导（雏形第 4.1 节）、会话状态、疑似兜圈子、上下文阈值、事件比较、依赖成环检测和分层布局；ODD 阶段词解析。约 2 人日 | 无。**先合并，作为其他工单的共同基础** | `node:test` 单元测试，覆盖 10 条推导规则的顺序、成环拒绝、阶段词解析；`npm run check` |
| T2 会话事实采集 `taskOverview.sessions` | `agents.list` 订阅；对被跟踪的会话用 `timeline.subscribe`（最后活动、最新 `todo`、失败哈希）；启动时和重连后向前补读；`agent.turn.after` 读最后回复；主机间 RPC `taskOverview.sessionFacts`；内存缓存。约 2.5 人日 | T1 | 单元测试（用夹具模拟时间线事件）；`npm run test:daemon` 在隔离守护进程中核对 `todo`、上下文、活动时间 |
| T3 需求登记 `taskOverview.registry` 与工具 | 三个会话工具与注入条件；需求文件（0700/0600、原子替换、损坏时停写）；`revision`、`opId` 去重；事件保存；跨主机汇总（`invokePlugin`，降级为“部分数据”）；`view`、`watch`、`fleet`、`events`、`needs.local` RPC；`rpc-lib.ts` 允许列表；PR 状态读取（`services.github().read`，限速跳过）。约 3 人日 | T1；与 T2 并行，用 T2 的接口桩 | 单元测试；`npm run test:daemon` 调用工具写入和读回；`npm run check:paseo` |
| T4 右侧栏界面 | `addWorkspacePanel`（explorer）、标题栏按钮（数字、按工作区注册和移除、第 1.1 节的一次性默认选中）、Command Center 项；需求头部、阶段条、卡点、`View` 拓扑图与列表视图、任务详情、子会话卡片、事件、图例；`layout.compact` 列表视图；“打开会话”跨主机跳转。约 3 人日 | T1 契约；用夹具数据，与 T2、T3 并行 | 界面夹具截图（亮色、暗色、窄宽）；真机 GIF：主会话工作区第一次显示时自动选中，切换子会话标签后不变，收起再打开仍显示 |
| T5 告警 `taskOverview.alerts` 与总览屏幕 | 上下文阈值、子会话卡住时给主会话发一次消息（不重复）；插件屏幕「任务总览」三栏；`machine.json` 区块 `taskOverview` 与 `config/machine.example.json`。约 1.5 人日 | T3 | 单元测试（重复条件只发一次）；真机看总览屏幕 |
| T6 文档 | `OVERVIEW.md`、`README.md`、`docs/task-overview.md`。约 0.5 人日 | T3、T4 定稿后 | 评审 |
| T7 DSH 技能 PR | 雏形第 9 节第 4 步，加上第 2 节这里的 12 条。约 1 人日 | T3 的工具契约冻结后 | DSH 仓库检查；用一个测试需求跑一次登记 |

部署和双机真机验收按插件验证技能执行，在 T1–T6 合并后进行，不单独算工单。云端主会话（第 4 节问题 A）列为验收项。

## 6. 对方案雏形的具体修改建议

**第 1 节**

- “只有带 `role=main` 和 `need=<单号>` 标签的会话能写”改为：“打开时有 `role=main`，或在置顶工作区且不是子会话的会话会注入工具；执行时再检查 `role=main`；需求键取 `need`，没有时取 `issue`。”

**第 2 节**

- “需求阶段流水线（10 个阶段）”改为：“用 ODD 的 11 个阶段词，从工作区名解析”（待问题 11 确认）。
- “会话‘现在在做什么’”补充：Codex 取进行中项的 `text`；ACP 取第一条未完成项并标“推测”；云端会话没有待办清单。
- “卡住”：`lastActivityAt` 不存在，改为“插件用时间线订阅记录的最后活动时间”。
- “交付回报评论通知主会话”补充：送达只到同一主机的会话；云端或跨主机时用 `watch_delivery.py` 兜底。
- 增加一行“收尾 5 个环节（按清理记录推出）”：删除，收尾只看阶段“已完成”和 `closeout=done`。

**第 3.1 节**

- 删除“最后活动时间 `lastActivityAt`”，改为“时间线订阅中最后一个事件的时间；没有订阅时用 `activeTurn.startedAt` 或 `updatedAt`”。
- “工作项清单”和“最后一轮回复”改为第 1 节第 8 条的订阅加补读做法。
- “上下文占用”补充：守护进程重启后，空闲会话在下一轮之前为 `unknown`。
- “属于哪个需求”补充：主会话可能只有 `issue` 标签。

**第 4.1 节**

- 第 6、7 条写明角色映射：`review` 推出评审中，`quality` 推出验证中；`module`、`ui`、`scheme`、`delivery` 算实现会话。

**第 5.1 节**

- 注入条件按第 1 节第 4 条重写。
- 删除“会话在置顶工作区中（标签在创建后才补上的主会话）”的说法：置顶工作区判定本身就覆盖这种情况。
- 写明执行时用 `context.paseo` 读标签，因为工具上下文没有 `labels`。
- 写明补标签后要重载插件或重开会话才会有工具。

**第 5.3 节**

- `stage` 操作改为可选的“按仓库的细分阶段”（待问题 11 确认）。

**第 6.2 节**

- 跨主机调用写 `invokePlugin`（`core/hosts.ts:178`）。

**第 7.1 节**

- 删除“做法同心跳气泡”，改为“与输入框气泡同样的注册和更新接口”。
- 写明窄窗口只显示 1 个插件头部按钮。
- 增加“默认选中「任务概览」”一段（第 1.1 节第 3 条）。
- 依赖边只用 `View`，删除内联 SVG 和 `DocumentFrame` 的备选。

**第 7.3 节**

- 删除“手机上 Explorer 栏是否可用”的不确定说法。手机有右侧 Explorer 面板，手机上不自动打开。

**第 8.3 节**

- 删除 `taskOverview.watch` 的“不支持时每 5 秒读 `view`”。写明订阅开始时先推完整视图。
- 允许列表的位置是 `scripts/rpc-lib.ts`。

**第 9 节**

- 第 4 步补上第 2 节表中第 1–12 条。
- 增加第 2 节第 5 条：处理 `context` 工作区脚本和 `paseo.json`。

**第 10 节**

- 用本文第 1 节的结论替换。
- 仍需真机确认的只剩：第 5 条（云端主会话调工具）、第 9 条（跨主机打开会话）、第 10 条（手机布局）、第 11 条（30 个以上工单的性能）、第 13 条（自动选中的实际效果和窄窗口下的表现）。

**第 11 节**

- 按本文第 4 节修正：问题 3、10 不必问用户；问题 11 改推荐；新增问题 A、B。
