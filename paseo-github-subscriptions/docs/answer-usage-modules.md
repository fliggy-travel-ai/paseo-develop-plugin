# 账号额度与问题答复模块（#1737 第二期）

四个部分：`usage.claudeAccounts`（Claude 账号额度）、`core/session-roles`（会话角色）、`answer.quietChildren`（子会话免提醒和事件转发）、`answer.escalation`（升级通知）。四部分都在主实例运行。三个模块默认关闭，在 `machine.json` 的 `modules` 中打开。

页面用的 RPC 按 #1737 的“RPC 约定”实现，契约在 `shared/claude-accounts.ts`、`shared/escalation.ts`、`shared/quiet.ts`。

## 会话角色（core/session-roles）

**主会话 = 置顶且未归档的工作区中的会话，与父会话同在一个工作区的子会话除外。** Paseo 0.17 起子会话默认建在调用方工作区，所以父会话标签 `paseo.parent-agent-id` 指向同工作区中未归档的会话时，该会话是子会话；父会话已归档（接班）、在其他工作区或其他主机时，仍按工作区判定。父会话标签另用来找子会话事件的转发目标。三处使用同一判定：

| 功能 | 旧判定 | 新判定 | 行为变化 |
|---|---|---|---|
| 停滞会话 | 没有父会话标签的会话 | 置顶工作区中的会话 | 不在置顶工作区、也没有父会话的会话（例如临时会话）不再报停滞。置顶工作区里带父会话标签的会话会被当作主会话检查。**约定：不要把子会话建在置顶工作区里。** |
| 子会话免提醒 | 工作区未置顶且未归档的会话 | 同左 | 无变化。读不到 `workspaces.json` 时不清除任何提醒（旧版会把所有会话当作子会话清除）。 |
| 升级通知 | 登记表 `main-agents.tsv` 里的会话 | 置顶工作区中的会话 | 范围从登记表（约 8 个）变成全部置顶工作区的会话。登记表和接班映射不再使用。 |
| 事件转发 | 登记表接班映射 | 沿父会话标签**逐层向上**到置顶工作区中的主会话（多层子会话也行，防循环）；那个主会话已归档、已关闭或不再置顶时，发给它所在工作区最近活动的主会话；找不到只记录 | 接班逻辑是新写的，见 `tests/session-roles.test.ts`。 |

**读不到置顶状态时不猜**：`workspaces.json` 不存在、无法读取或无法解析，都按错误处理并在页面显示原因——不清除任何提醒、不升级、不判停滞。

**读不到 Paseo 配置时不猜**：`core/legacy-plugins.ts` 判断旧插件是否仍启用，**只有 `config.json` 不存在才算没启用**；读取或解析出错按“旧插件仍启用”处理，并在页面显示原因（额度模块不启动、升级通知不启动也不发送、事件转发打不开）。

## usage.claudeAccounts

迁入 `/Users/<用户>/Documents/Workspace/paseo-plugins/claude-quota-resume`：额度来源、额度耗尽后自动继续、登录续期、Provider 显示名称加额度、账号显示标签、跨用户查询。

- **来源 ID**：默认 `claude-accounts`，可在 `claudeAccounts.sourceId` 改。
- **旧插件保护**：同步读取 `~/.paseo/config.json` 的 `plugins`。旧插件 `claude-quota-resume` 仍启用时，**不注册额度来源，整个模块报错**（页面 `claude-accounts.snapshot` 返回原因，写操作被拒绝）。原因：来源 ID 重复会让整个实例停止；两处同时运行还会重复改写 Provider 显示名称、重复发送继续消息。
- **自动继续默认值**：`claudeAccounts.autoResumeDefault`（默认 `false`）。没有单独选择过的会话（含新会话）按这个值处理；会话卡片上的勾选是单独选择，保存在 `enabled-agents.json` 或 `disabled-agents.json`，默认值改变后仍保留。归档会话时清掉它的选择。页面（“本机配置”面板的“新建 Claude 会话默认开启自动继续”开关）保存在 `quota/settings.json`，优先于 `machine.json`。
- **聊天中的额度不足卡片**：客户端在 `usage.claudeAccounts` 运行时同时为 `assistant_message`（`quota-resume`）、`error`（`quota-resume-error`）和 `notification`（`quota-resume-notification`）三种时间线条目注册转换器，匹配 5 小时/会话额度提示并渲染带倒计时与「额度恢复后自动继续」开关的卡片；不含额度提示的条目保持原样。插件重载瞬间若 `modules.status` 暂时失败会有限次重试。`claude-accounts.retry-status` 核对末尾条目类型、内容与时间戳（允许 5 秒内的实时流偏差），避免同一会话重复出现相同提示时出现多张卡片；后台尚未记录 `retryAt` 时按提示中的重置时间与时区（例如 `· resets 2:50am (America/New_York)`）换算倒计时。
- **输入框上方的额度标签**：Paseo 把助手消息依次交给各插件改写，只采用第一个接手的结果，顺序按插件名排列。better-paseo 等插件先接手时，上面的卡片不显示。为此客户端另按会话注册 composer pill（`addComposerPill`，标签 ID `quota-resume`），数据来自服务端，不读消息原文：
  - 服务端在 Claude 会话一轮结束、识别到额度用尽时记录检测结果（`detections.json`，含检测时间和原文中的重置时间）。后台从额度来源确认重置时间后排上任务（`jobs.json`）。`claude-accounts.quota-waits` 列出所有在等额度的会话，`claude-accounts.quota-wait-status {agentId}` 返回单个会话；`quota-waits` 已加入 `scripts/rpc.ts` 的只读允许列表。
  - 轮次失败时只用失败原因判断额度。轮次正常结束时，按收到的轮次开始时间排除旧条目，只读本轮最后一条助手消息、错误或通知。重载后未记录轮次开始时，只检查时间线最后一条这类消息，并跳过明确属于其他轮次的消息。启动扫描也只看最后一条这类消息。只有该消息是额度用尽提示时才查询额度。
  - 状态（`retryAt` 均已加 30 秒宽限）：
    - `waiting`：已排上继续任务，重置前；`retryAt` 为继续时间。
    - `estimated`：还没排上任务，只有消息原文中的重置时间，且时间未到；`retryAt` 为预计恢复时间，不能确认会继续。
    - `checking`：已识别额度用尽，重置时间未确认。
    - `resuming`：已到时间且自动继续开着，正在检查会话并发送。
    - `recovered`：已到时间且自动继续关着。额度已恢复，标签保留；用户开启自动继续后，下一次检查（30 秒内）继续。
  - 标签文字：`recovered` 为“额度 · 已恢复，未开自动继续”。其他状态在自动继续关着时为“额度 · 未开自动继续”；开着时为“额度 · 2小时05分后继续”（`waiting`）、“额度 · 预计 2小时05分后恢复”（`estimated`）、“额度 · 正在继续”或“额度 · 等待恢复”。点开后是「额度恢复后自动继续」开关和精确到秒的说明。开关与卡片共用 `claude-accounts.set-auto-resume`、`enabled-agents.json` 和 `disabled-agents.json`。
  - 客户端共享状态：卡片、标签和弹出层读同一份客户端状态（`client/quota-resume/waits-store.ts`）。任一处切换开关后，其他处在保存期间就显示新值；保存失败时一起恢复原值。每个请求按开始顺序编号，只采用最新的结果：较早开始的全量轮询不覆盖较新的单会话读取；保存期间或保存完成前开始的读取不覆盖选择。全量轮询不重叠。
  - 客户端每 15 秒读一次 `quota-waits` 并重算标签文字。偶发读取失败保留上次结果，连续三次失败清空标签。会话开始新轮次时保留已排上的任务和标签，暂缓发送继续消息。旧轮次尚在进行的补查或发送前核对失效。
  - 新轮次仍因额度用尽结束，且原重置时间未到时，只更新任务中的会话快照时间，标签沿用原来的继续时间。正常结束、取消或原重置时间已到时，清除旧任务。如果额度仍耗尽，重新查额度。继续消息发送完成、会话归档，或补查期限结束而未排上任务时，标签也会消失。
  - 轮次运行标记只保存在内存中。重载后，待发送任务仍使用所保存的快照时间核对会话。快照时间不一致就取消任务。发送结果未知时停止自动重试。
  - 发送前再读一次会话最后一条消息。不是额度用尽提示时，取消任务、不发送，日志写“会话最后一条消息不是额度报错，未自动继续”。旧版本或错误识别留下的任务因此不会发给已经不在等额度的会话。读取失败时不发送，下一次检查重试。
  - 插件重启时载入未过期的检测记录，再列出已有会话并逐个检查；列出成功后，已不在等额度的会话（例如已在运行）的记录被删除。列出失败时保留记录，下一次检查（30 秒后）重试；单个会话检查失败时保留它的记录，直到补查期限结束。
- **状态文件损坏与停止**：`jobs.json`、`enabled-agents.json`、`disabled-agents.json` 或 `detections.json` 读不出内容时，报错（插件日志和设置页的错误信息），保留原文件，不覆盖：
  - `jobs.json` 损坏：不记录额度用尽、不排任务、不发送继续消息，不显示额度标签。
  - 选择文件损坏：保存选择时报错，界面显示“保存失败”。
  - `detections.json` 损坏：检测记录只在内存中保存。
  - 修复或移走文件后重载插件。插件停止后不再写这几个文件，正在进行的发送结束后也只改内存；保存选择报错。
- **状态目录** `~/.paseo/github-subscriptions/quota/`：`jobs.json`、`detections.json`、`enabled-agents.json`、`disabled-agents.json`、`usage-history.json`、`cross-user-providers.json`、`cross-user-cache.json`、`renewal/`、`settings.json`、`membership-renewals.json`。账号显示标签在 `~/.paseo/github-subscriptions/labels.json`（隐藏邮箱 → 显示名称）。
- **会员到期**：设置页通过 `claude-membership.list` 和 `claude-membership.set` 读写当前主机的 `quota/membership-renewals.json`。使用 Anthropic 返回的邮箱做索引。Apple 登录使用隐藏邮箱，账号显示标签只影响名称。每个邮箱只列一次。仅由内置 `claude` 来源提供额度卡片的默认账号不开放填写。已保存但离开插件额度账号列表的条目标注「账号已不在本机」，仅可清除。额度模块未在当前主机运行时，页面提示无法设置。独立用户通过已有额度查询结果确认身份，打开设置页不会发起额度查询。填写与清除在下一次插件额度报告中生效。插件在可用报告中添加 `membership_renewal`，覆盖本用户和独立用户账号。额度报告为 `error` 或 `unavailable` 时，没有 `details` 字段，卡片不显示「会员到期」。
- **续费时间**：日期和时间采用北京时间（Asia/Shanghai）。当月缺少所填日期时使用月末。续费时刻过去后使用下月日期。倒计时按完整单位显示天和小时、小时和分钟、或分钟。剩余时间不足 3 天时为警告色，不足 1 天时为危险色。尚未填写的账号不显示明细。状态文件不可读时设置页报错，插件保留文件及其他额度数据。
- **查询合并与失败等待**：额度面板、容量计算和新建会话检查在同一插件进程、同一状态目录内共用普通账号和独立用户的查询、缓存及等待；各自的登录续期和额度身份校验仍独立，保存前合并较新的额度历史。成功结果缓存五分钟，401/403 按凭据缓存五分钟，新凭据不复用旧响应。普通账号的连接失败、超时和 5xx 按五、十、二十、三十分钟递增等待，成功后恢复正常缓存；服务端要求更长等待时遵守服务端时间。429 按账号遵守 Retry-After，缺失时等待十五分钟。界面刷新和创建新的检查实例不会绕过等待。
- **失败记录与提示**：`request-cooldowns.json` 保留原有账号哈希 → 429 截止时间，并新增 `failures`（账号与接口哈希 → 故障类别、次数、截止时间）和 `aliases`（配置目录哈希 → 账号哈希），不保存凭据、凭据指纹、邮箱或接口响应。启动时只读合并旧 `claude-quota-resume/request-cooldowns.json`，采用较晚截止时间；身份资料暂时缺失时继续遵守原账号等待。资料接口临时失败时不额外探测额度，提示具体原因和下次允许重试时间。日志只记实际失败请求的账号哈希前缀、接口、结果和重试时间，本地等待不重复记为服务端限流。
- **浏览器额度随云端 Provider**：`claude-browser` 只为当前启用的云端 Provider 各发现一张额度卡。`providers.cloudSession` 关闭，或 `config.json` 里该 Provider（含 `extends: cloud-session` 的实例）被停用时，不发现对应的卡。没有单独写过云端 Provider 时，按模块注册的内置 `cloud-session` 算一张。卡片名称用 Provider 名称。浏览器记录按邮箱、环境名称对上 Provider；只剩一个 Provider 和一条记录时配成一对。对不上的 Provider 仍占一张卡，并说明还没有同步到浏览器额度。多出来的浏览器记录不单独成卡。上报、网页提问和原始额度记录保留，不增加 Claude 额度请求。旧浏览器记录首次加载时补取 AdsPower 登录标签，并将 `adspowerLoginMethod` 写入 `browser-usage.json`；回滚到不识别该字段的旧插件前需移除该字段。

### 复制自 Paseo 自带插件的文件

`server/vendor/paseo-0.15.0/claude-usage-source/` 原样复制 Paseo 0.15.0 自带的 `claude-usage-source`，保持相对路径：`server/usage.ts`、`server/stores.ts`、`shared/input.ts`、`icon.svg`。Paseo 升级后运行 `npm run vendor:check`（自动在 `/Applications/Paseo.app` 里找，也可用 `-- --paseo-builtin <目录>` 指定）比较，有差异就重新复制并更新 `scripts/paseo-vendor.ts` 中的版本。自有逻辑都在 `server/modules/usage-claude-accounts/`，账号绑定输入的扩展在 `shared/continuity-input.ts`。

复制来的文件用 `./x.js` 导入同目录的 `.ts`，Paseo 打包时能解析，Node 直接跑不行。`npm test` 通过 `tests/resolve-js-to-ts.mjs` 解决。

### 迁移旧状态

模块启动时自动运行（`migrateLegacyClaudeQuota`），**只复制，不移动、不覆盖，可重复运行**：

1. 先停用旧插件 `claude-quota-resume`（`paseo plugin disable`），否则模块拒绝启动。
2. 打开模块并重载本插件。模块把 `~/.paseo/claude-quota-resume/` 的 `jobs.json`、`enabled-agents.json`、`disabled-agents.json`、`usage-history.json`、`cross-user-*.json`、`renewal/` 复制到 `quota/`，并把 `account-labels.json` 并入 `labels.json`（已有标签不覆盖）。
3. 旧目录保留到旧插件被删除（稳定 14 天后）。回滚：关闭模块，重新启用旧插件，旧状态未动。

旧插件停止时会恢复 Provider 原名称，新模块下一分钟重新加上额度。`cross-user-providers.json` 里是本机查询程序的绝对路径，只留在状态目录，不进仓库。

## answer.quietChildren

迁入 `subsession-quiet`（待查看清除）和 `event-notifications` 中“子会话事件转发给主会话”的部分。

- **免提醒**（`quietChildren.enabled`，默认开）：子会话结束、出错或提问后清除“待查看”；等待工具授权的子会话保留提醒。清除用未公开接口 `clearAgentAttention` 和 `clearWorkspaceAttention`，Paseo 升级后要核对。Paseo 先发通知、插件后清除，所以系统弹窗仍会出现一下。
- **提问提醒**：子会话的提问提醒**只有在提问有人接手时才清除**——事件转发已打开且找到转发目标，或旧的转发插件仍在运行；否则保留。
- **事件转发**（`quietChildren.forwardEvents`，默认**关**）：子会话的提问，以及需要用户接续的事件（合并 master、复盘），发给所属主会话；主会话有待答问题时先等。普通的完成、出错、命令失败只记录，不叫醒主会话。与旧插件一致，还会订阅每个子会话的时间线检查 shell 命令失败（带退出码的终态或失败；`gh pr checks` 退出码 8 不算）：普通失败只记录，命令本身含合并 master 或复盘时才转给主会话。命令输出和 heredoc 正文不参与判断。跨主机与本机用同一规则。普通失败只保留调用状态和退出码。转发用 `【会话事件通知】` 写来源、下一步和退出码，可附输出摘要与提问请求编号。完整的原始事件仍留在审计中。每个子会话一个订阅，随事件转发开关一起启停。
- **Antigravity 本轮外续跑**（#2258，随事件转发启停）：Antigravity 的后台命令（`IsDaemon`）不保持本轮，本轮先结束；命令结束后它会自己继续推理、调用工具和回复，但这些时间线事件没有 `turnId`，会话一直是空闲，不触发回合事件，Paseo MCP 也不发完成通知。转发模块在子会话时间线订阅上识别这类事件（只对 `antigravity` 及 `antigravity-*` 提供方），最后一条事件之后静默 60 秒，向主会话发一次 `background_resumed` 事件（正文可附最后一条助手消息的摘要，条目数与起止时间保留在审计中）。仍有运行中的本轮外工具时继续等待，最多 10 分钟后照常发送并注明运行中工具数（常驻服务不会结束）。新回合开始时放弃跟踪；订阅回放的 10 分钟前的事件不算。不给子会话发续接。巡检脚本可用 `scripts/out-of-turn.ts <会话 ID> [--server <serverId>]` 只读判定同一状态。
- **旧插件保护**：旧插件 `event-notifications` 仍启用时，事件转发不能打开（页面显示原因）。免提醒可以和旧插件 `subsession-quiet` 同时运行，清除操作是幂等的。
- **跨主机**：父会话在另一台主机时，经已登记的主机通道转发，并调用对方的 RPC `quiet.resolve-main` 确认现任主会话；两台都要安装本版插件。
- 状态目录 `quiet-children/`：`settings.json`、`handled.json`（最近处理记录）、`forward-state.json`、`forward-events.jsonl`。旧 `subsession-quiet` 没有状态，不需要迁移。

## answer.escalation

迁入 `event-notifications`（用 2026-11-08 修好启动重试的那份）中的升级通知。插件不自动代答：问答模式（`answer.presence`）控制是否播报语音提醒，升级通知按时段规则把未答提问发给总控（Grok），由总控按用户选择画像决定。

- **范围**：主会话（置顶工作区中的会话）的提问和错误；独立浏览器扩展上报的网页提问（未绑定到原生提问时，通过 `enqueueExternal` 进入升级通道，问题结束时通过 `closeExternal` 自动结束待办记录）；新建项目（`escalation.newProjects`，默认开启）；新建工作区（`escalation.newWorkspaces`，默认关闭，含同路径重复创建）；额度报警（`escalation.quotaAlerts`）。旧 `escalation.newObjects` 只在未设置 `newProjects` 时决定新项目提示。关闭工作区提示时仍读取工作区标题。
- **主会话额度错误**：轮次失败和会话变为出错都可触发升级。能从错误文字解析出额度重置时间时，按会话 ID 和重置时间戳去重。状态快照缺少可用的错误文字时，读取同一轮的时间线。去重键随首次入队保存，事件送达、过期或插件重载后仍有效。无法解析重置时间时，沿用各入口的去重方式。
- **asked 负载扩展字段**（`schemaVersion: 1` 保持不变）：`questionSummary.text` 取第一个问题的正文（`input.questions[0].question`），顶层追加 `serverId`、`needId`、`workspaceTitle`、`requestId`、`answerVia`（`paseo-permission` | `cloud-session` | `browser-only`）、`prompts`（含 `answerKey` 与 `options`，覆盖 `AskUserQuestion`、`request_user_input`、`request_user_input_async`）、`audience`（`{ ownerOnly, category, reason }`，按优先级匹配 `daily_task`、`retro_review`、`local_confirm`、`final_acceptance`、`login_verification`、`payment`、`destructive_cleanup`，合并与发布不标 `ownerOnly`；本机确认关键词可在 `machine.json` 的 `ownerOnly.localKeywords` 或 `escalation.ownerOnly.localKeywords` 配置）、`presence`（`{ mode, source }`）、`features`（`['prompts', 'audience', 'serverId']`）。工作区表始终维护，包括关闭工作区创建提示时。
- **时段规则**：`timezone`（默认 `Asia/Singapore`）、`immediate`（立即时段，默认每天 01:00–09:30、工作日 12:00–14:00，左闭右开）、`delayMinutes`（时段外等待的分钟数）。时段外的问题等满 `delayMinutes` 后升级，进入立即时段马上升级。**默认 `delayMinutes` 是 0（全天立即），与旧插件的实际行为一致**——旧插件文档写“其他时段等 30 分钟”，但代码里这条规则没有接入。要启用文档里的规则，把它设为 30。
- **只有实际发送**：影子模式已删除。`machine.json` 的 `escalation.delivery` 或页面旧设置（`escalation/settings.json`）写着 `shadow` 时照常读取，按实际发送处理，日志提示可以删掉这一项。去重记录只用 `state.json`；旧的 `state-shadow.json` 不读不写，文件保留不动。
- **旧插件保护**：旧插件 `event-notifications` 仍启用时本模块不启动、不发送（避免同一事件发两次），编辑面板显示“旧插件仍启用，先停用”。停用旧插件后重载本插件才开始发送。
- **投递通道**：`machine.json` 的 `escalation.channel` 选 `webhook`（默认）或 `paseo-agent`（发给幕僚长会话）。
- **幕僚长会话通道**（`paseo-agent`）：
  - 找目标：在目标主机上按 `escalation.target.workspaceLabel` 筛选未归档工作区，再选出满足 `agentLabels` 全部键值的未归档会话。两项默认分别是「幕僚长」和 `role=coordinator`。取创建时间最新的一个，创建时间相同按会话编号升序选取。发送前重新读取目标；候选已归档时检查下一位。
  - 目标主机：`escalation.target.serverId` 不写表示本机；写另一台主机的 serverId 时，经已登记主机通道发送（与子会话事件转发相同的通道）。两台主机都发给 Mac mini 上的幕僚长时，只在 MacBook 上写 Mac mini 的 serverId。
  - 多候选告警：升级通知面板列出当前候选编号。插件日志按候选编号集合每主机只记录一次，去重记录在 `escalation/target-alerts.json`。重新读取时只剩一个或没有候选，面板撤下告警。升级通知、测试通知、完成通知空转、宿主兼容性、收尾和换号共用这个查找规则。
  - 发送：排队送达（`activeTurnBehavior: queue`），幕僚长正在运行时等这一轮结束。`messageId` 是通知编号。`【升级通知】` 后每个事件一行，包含事件、来源会话或需求、下一步和原链接。合并时用空行分隔各事件。正文后按需要附 `agentId`、`serverId`、`requestId`、`answerVia`、`ownerOnly`、`correlationKey` 等字段，一行一个 `键=值`。不同于题文的精确答复键用 `answerKey`，多题用 `answerKey.N`。字段值的空白和百分号用百分号转义。收尾与换号保留核查需要的会话编号与原因。Webhook 继续使用结构化负载。
  - 不发给自己：事件来自幕僚长会话自己时只记录；合并通知去掉幕僚长自己的成员。非主会话的事件沿用现有规则只记录。
  - 失败：找不到目标会话、连不上目标主机或读不到列表时，已知没有发送，引擎按原规则退避重试。发送本身报错时结果未知（可能已经送达）：不重发，事件移出队列，`events.jsonl` 写 `delivery-unknown`。两种情况都计入连续失败告警。
  - 送达时 `events.jsonl` 的 `delivered` 记 `channel: paseo-agent`、`targetAgentId`、`targetServerId`。
  - 主会话收尾（`main_finalized`）、换号（`main_switch_queued`、`main_switch_cancelled`、`main_provider_switched`、`main_migrated`、`main_migration_planned`）和换号异常（`lb_exception`）通知同样走这个通道，摘要行用中文事件名；发送报错同样不重发（审计记 `delivery-unknown`）。容量（`capacity`）约每 9 分钟一条、负载较大，这个通道下只记录不发送（审计记 `recorded-only`），幕僚长派发前用 `capacity.snapshot` 实时查。送达后审计记 `delivered`。这些事件不计入升级通知的连续失败告警，按所属模块单独计数（见「主会话收尾与容量」）。
  - 编辑面板不显示 webhook 设置，改为“通知对象：幕僚长会话”卡片（见下面“编辑面板”）。`escalation.snapshot` 的 `channel` 是当前通道，`target` 是当前解析到的幕僚长会话（`found`、`agentId`、`title`、所在主机 `host`、标签条件，读不到时 `error` 写原因），每次读取快照时重查；webhook 通道 `target` 为 null。“发测试通知”（RPC `escalation.test-webhook`）在这个通道下排队发给幕僚长，摘要第一项是“测试”。
- **webhook**：地址和鉴权头只从环境变量或 macOS Keychain 读取，服务名写在 `machine.json` 的 `escalation.webhook`（`urlEnv`/`authEnv`，或 `urlService`/`authService`/`account`）。仓库里没有地址、凭据和服务名。旧插件的服务名写在旧源码 `server/webhook.ts` 里，迁移时抄到 `machine.json`。额度报警 webhook 的凭据：环境变量 `QUOTA_WEBHOOK_URL`/`QUOTA_WEBHOOK_KEY`、`~/.config/dsh/quota-webhook.json`，或 `quotaAlerts.fileDirectory`（目录里 `url` 和 `key` 两个文件）。
- **投递失败告警**：同一投递目标（webhook 按地址和鉴权头的指纹区分，幕僚长会话通道按通道区分）连续 3 次投递失败后，`escalation.snapshot` 的 `error` 写出原因，控制台显示“升级通知异常”提示条，模块状态仍是运行中。HTTP 401 或 403 时写“Webhook 鉴权被拒绝（HTTP 401），已连续 N 次投递失败，请在升级通知中更换鉴权信息”；其他状态码或没有响应时写“Webhook 已连续 N 次投递失败（最近一次：HTTP 500 或网络错误）”。幕僚长会话通道写“升级通知已连续 N 次投递失败（最近一次：找不到幕僚长会话或发给幕僚长会话失败）”。N 随后续失败增加。第一次达到 3 次时写一行插件日志，之后不再每次写；日志和提示不含地址、鉴权头和事件内容。下一次投递成功、测试通知发送成功或在面板中更换 webhook 后，告警自动消失。升级通知开关关闭时快照不显示告警；在面板中关闭升级通知时清除告警，重新打开后从 0 开始计数。webhook 通道只计 POST 的结果：读不到凭据由面板的 webhook 状态显示，不计数；插件停止打断的请求也不计数。计数只在内存中，重载后从 0 开始：重载时引擎丢弃启动前的积压，问题还在时新事件很快再次达到 3 次。
- **已结束的升级记录不再重试**：投递失败的事件由引擎退避重试（最多 12 次、30 分钟）。重试前如果这条升级记录已自动结束（会话已归档、不存在或已关闭，提问已不再等待），事件从队列丢弃，不再发送，`events.jsonl` 写 `outbox-closed`（字段与 `outbox-expired` 相同，`reason` 是结束原因）。
- **预筛**：`escalation.prefilter` 写 `{ command, script }`；脚本输出 `{"action":"suppress"}` 时不发送。没有配置就不预筛。
- **编辑面板**：时段规则（免等时段的删除和添加、其余时段的等待分钟数，每处都有保存按钮，结果在原位置提示成功或失败原因）；webhook 通道显示“Grok bot 类个人机器人通知 Webhook”（地址、域名、8 位识别码，保存或更换地址，发测试通知）；幕僚长会话通道显示“通知对象：幕僚长会话”（会话名、所在主机，找不到时写出工作区标签和会话标签条件，找到时可发测试通知）。卡片描述和底部说明按通道写“通知 Grok”或“通知幕僚长会话”。通知记录不在面板列出，在“待办总览”的处理记录中查看；`escalation.snapshot` 仍返回 `recentDeliveries`。
- **待办中的升级事件自动结束**：来源提问不再等待时（已回答、已取消、权限已处理，或会话不存在、已归档、已关闭），升级事件自动移出“待办总览”，`events.jsonl` 写 `record-closed`，待办的处理记录显示“已自动结束（原因）”。出错事件在会话继续运行后结束；60 秒内合并的出错事件要全部成员会话都恢复运行、不存在、已归档或已关闭才结束。触发点：权限钩子、会话列表订阅推送、启动时对账一次、之后每 60 秒对账一次（逐个查询有未结束事件的会话，查询失败的保留到下次）。启动后 2 分钟内只按“会话已归档或不存在”结束：守护进程重启后会话恢复前等待列表为空，不能据此判断提问已结束。旧记录没有请求编号，启动时从 `events.jsonl` 按通知编号回填；回填不到的，会话没有任何等待中的请求才结束。同一轮对账也清掉引擎中已送达但已不再等待的提问。“标为已处理”仍可用；按钮等待超过 15 秒提示超时并恢复，随后重新读取列表。跨主机：每台主机只结束自己的事件，两台主机都要部署本版本。
- **状态目录** `escalation/`：`settings.json`、`state.json`、`events.jsonl`（审计）、`records.json`（待办的升级事件和处理记录）、`quota-alerts.json`。

### 迁移旧状态

模块启动时自动运行（`migrateLegacyEscalation`），**只复制，不移动、不覆盖**：

0. 旧插件仍启用时**不复制**（它的状态还在变），停用后重载才复制；切到实际发送前会再试一次。
1. 旧 `~/.paseo/event-notifications/state.json` → `escalation/state.json`（实际发送模式的去重记录）；`quota-alerts.json` → `escalation/quota-alerts.json`。
2. 额度报警凭据目录：旧插件默认目录写在旧源码里，请抄进 `escalation.quotaAlerts.fileDirectory`；开了额度报警却没有凭据时，页面显示警告（升级通知开关关闭时额度报警不发送，也不显示这条警告）。
3. `events.jsonl` 不复制，留作旧记录。`config.json` 不复制：日志里给出建议值（`delivery`、`webhook` 的环境变量名），请手动写入 `machine.json`。`mains`、`children`、`mainAgentsFile` 不再使用。
4. 切换顺序：先停旧插件，再打开本模块并重载。旧插件未停用时本模块不发送。

## 已知限制

- 订阅、钩子和连接部分（`runtime.ts`、`forward.ts`）没有自动化测试：它们依赖运行中的守护进程。投递、时段、配置、迁移、角色判定、清除队列和 RPC 都有单元测试。需要用真实守护进程观察。
- 额度来源的 `icon` 写成插件内相对路径 `server/vendor/paseo-0.15.0/claude-usage-source/icon.svg`；如果 Paseo 不按插件根目录解析，只是不显示图标。

## 主会话收尾与容量

`dispatch.finalize` 和 `capacity.mainSessions` 默认关闭。在运行 Claude 主会话的主机上，按需要在 `machine.json` 的 `modules` 中开启。迁移模式 `capacity.migration.mode` 默认是 `off`；开发联调使用 `shadow`，确认旧负载均衡职责已停止后再使用 `live`。

带 `role=main` 和 `need` 或 `issue` 标签的会话会自动收尾：解绑父会话、按需置顶工作区并加「主会话」标签。首次启用时已有的主会话作为基线，不自动收尾；启用后成为主会话的会话才自动处理。收尾结果按会话和单号保存。之后手动取消置顶不会被收尾任务重新置顶。`dispatch.finalize` RPC 可按会话编号手动重试。

`capacity.snapshot` 返回 Claude 账号额度、预测容量和本机 Provider 比较表。与上游派发协作时，先检查建议的 Provider 与三条约束，再提交派发。手动点名账号的会话设置 `dsh.lb=manual`，耗尽时发例外事件。五小时额度用尽或周额度不超过 5% 时，符合条件的主会话可迁移到有余量的本机 Claude Provider。

- `capacity.algorithm` 默认 `shadow`，旧 `canAdd` 和派发目标继续生效，新估算在 `comparison` 及账号附加字段中显示。`legacy` 关闭采样和新比较。`stage` 使用阶段容量，并用同一函数排序派发与换号。模式独立于迁移的 `off`、`shadow`、`live` 开关。
- 仅用十分钟内的可用额度报告决策。按工作区阶段给主会话分重、中、轻。子会话、独立会话与总协调按运行状态计费。运行中或初始化时计重，其余状态在快照标 `idle`，预计消耗为 0。主会话仍按工作区阶段计算。按已核实的账号身份汇总同一登录的本机和远端负载。已知共享账号的远端负载无法读回时，暂停推荐该账号。档次配置用于核对实时套餐，预热账号仍受并发限制。
- 候选须能撑到 5 小时额度重置，并满足 5 小时稳态和周预算。稳态保留 15 个百分点。周额度高于 5% 且预算不足时，可给轻负载一个试行席位，仍需通过两条 5 小时约束。Pro 短接容量单列，不用于默认派发或迁移。排序先比加入候选后的周速率差距，再比 5 小时速率差距。周窗口的约束和排序使用窗口平均速率，额度读数距窗口开始不足 24 小时时使用阶段预测。5 小时窗口的读数距窗口开始不足 30 分钟时也只用阶段预测。周回归速率用于展示近期走势。各窗口的 `constraintRateSource` 标明实际采用的约束速率来源。目标排除与源会话使用同一底层登录的别名。
- 同主机表 `comparison.rows` 包含 Provider、排名、原因、两个窗口余量和速率差距。只在可核实的 Claude 账号上计算容量。其他 Provider 显示未纳入模型。比较总数按底层账号去重。
- 已启用容量模块时，每 10 分钟复用读到的报告记录采样。冷启动用窗口平均速度，观测足够后用同一窗口内的回归速度。有效相邻读数用 EWMA 更新账号的背景、负载和周折算。采样每日日志保留 8 天，目录上限 20 MiB。损坏时保留文件并继续使用旧算法。可运行 `node --experimental-strip-types scripts/capacity-fit.ts <采样目录>` 离线拟合阶段系数并对比留出误差，工具不修改配置。可运行 `node --experimental-strip-types scripts/capacity-replay.ts <迁移日志> <含时区起点> <不含的终点>` 对账历史结果。
- 真机读回先确认两机安装提交和模块健康。只有 `comparison.complete` 为真、比较总容量大于零、三种场景和五账号排序复验通过，才将主宿主启用为 `stage`。另一台主机的容量模块关闭时，在隔离守护进程读回新字段。详细公式和回放边界见[容量方案](../../plans/143-capacity-by-stage.md)。

Paseo 0.19.0 支持原地切换。插件在 `capacity/migrations-state.json` 保存消息 ID 和截止时间，再把切换加入守护进程队列。会话待答时保留原 Provider，发送 `main_switch_queued` 告知等待答复。读回目标 Provider、切换标记和对应的首条提示后发送 `main_provider_switched`，`method` 为 `provider_switch`，新旧会话 ID 相同。交接最多包括最近 80 条时间线和 100,000 字符，当前决定以需求单为准。

原账号额度恢复时，插件撤回仍排队的切换。用户可在 Paseo 消息队列中撤回该条消息，或将会话标为 `dsh.lb=manual` 停止自动换号。撤回回执使用 `main_switch_cancelled`。两小时仍未生效，或确定切换被拒或派发失败时，插件确认消息已撤回或未入队且源 Provider 未切换，再走新建接任，通知标记 `method: new_session` 和回退原因。宿主不支持切换时直接走新建。已派发但结果未知时，保留待审记录并通知，不重复派发。解除待审前先核对切换标记和队列。降级到不识别原地切换记录的插件提交前，先完成或撤回本插件发出的所有排队切换。

余量变化至少间隔五分钟通知总控，每六小时发送一次心跳。收尾、容量、迁移及异常事件跟随升级通知的投递通道（`escalation.channel`）：`paseo-agent` 时排队发给幕僚长会话（容量事件只记录不发送），`webhook` 时发到 `escalation.webhook`。这些事件不受升级通知页面开关控制，审计在各模块目录的 `notification-events.jsonl`。

连续投递失败告警：`dispatch.finalize` 和 `capacity.mainSessions` 的通知器各有一个计数，阈值 3 次，规则与升级通知相同：同一投递目标连续失败才累加，目标变化时重新计数，计数只在内存中，重载后清零。幕僚长通道发送报错（包括结果未知）、找不到幕僚长会话、webhook 读不到凭据、请求失败或状态码不是 2xx，都算一次失败；重试也计数。送达后清零。幕僚长通道下的容量事件只记录，预筛跳过的事件不发送，两者都不改变计数。达到阈值时写一行插件日志，模块通过 `modules.status` 的 `alert` 字段报告告警文案（“收尾通知……”或“容量和换号通知……”）；模块关闭或出错时不返回。控制台在每个页面顶部的提示条显示告警，并给出打开升级通知面板的「查看」按钮；本机设置中已关闭的模块，在重载生效前也不显示。告警文案和日志不写地址、鉴权头和事件内容。影子模式发送 `main_migration_planned`。迁移失败会保留原会话，恢复自动继续设置并发出异常；周额度迁移回退时通知原会话继续工作。中途退出、归档结果无法确认或回退不完整时，持久标记为待审并停止再次迁移，需人工核查。真实 daemon 联调须核对收尾结果、逐账号容量和影子迁移记录。

人工核查待审迁移后，可调用 `capacity.clear-review {agentId}`。该操作将会话的 `dsh.migration-state` 改为 `cleared:<时间>`，将 `dsh.migration-lease` 改为 `released:<时间>`，读回两个标签，再删除并读回 `capacity/migrations-state.json` 中该会话的记录。返回值包含记录中的自动继续原值；解除待审不会改变当前自动继续设置。调用前应核查原会话、新会话及子会话的实际状态。

新会话通过检查后，插件在归档原会话前写入并核对 `dsh.migration-successor=<新会话ID>`。该标记保留在原会话上，即使原会话被迟到消息恢复、冷却期结束或插件重载，也不会再次迁移或自动发送继续消息。归档明确失败且回滚完成时清空标记；归档结果未知或回滚不完整时保留标记并转待审。解除待审不会清除接替会话标记，需要先核查哪一个会话继续负责需求。如果决定保留原会话，应先确认新会话已停止并归档，再将原会话的接替标签设为空字符串并读回核对。自动继续安排和发送前均通过守护进程读取这些状态，读取失败时不发送。

## 隔离用户登录续期

跨用户额度映射可选配置 `renewal`。配置保存在本机额度状态目录的 `cross-user-providers.json`，不提交真实账号路径或凭据。例如：

```json
{
  "/Users/pilot/.claude": {
    "command": "/trusted/provider-launch.zsh",
    "args": ["--pilot-usage"],
    "renewal": {
      "cwd": "/Users/Shared/Pilot/workspace",
      "probeArgs": ["--pilot-egress"]
    }
  }
}
```

`command` 必须是管理员管理的绝对启动器路径。启动器需要在隔离用户身份下支持官方 Claude 参数、额度查询和固定出口预检。`cwd` 必须是目标用户获准使用的绝对工作目录。预检必须由启动器校验该账号的预期出口，成功返回 `{"verified":true}`，失败返回固定 `egress-*` 错误。额度 helper 仍保留自己的出口校验。

仅在缓存到期的新查询前，插件先做出口预检，再让官方 Claude 接收一次 SDK initialize 控制消息，然后运行原额度 helper。整个流程共用三十秒预算，预检最多十五秒（启动器里的出口请求本身限五秒，其余留给 sudo 和沙箱），初始化最多六秒（含退出清理），为额度查询至少保留三秒。不发送用户提示词，不启用工具、MCP 或 Hooks，不产生模型回复。初始化应答只表示协议完成，实际凭据是否有效以随后的额度接口结果为准；初始化未完成但还有预算时，仍查询原有凭据。

并发请求共用一个流程；普通结果和错误缓存五分钟，出口探测超时只缓存一分钟，429 缓存十五分钟，持久缓存确保插件重载不能绕过冷却。凭据的读取和刷新由目标用户的官方 Claude 完成，插件不读取、复制或回传访问令牌和刷新令牌。未配置 `renewal` 的旧映射保持原查询行为。

先部署新版插件，再添加 `renewal` 配置。回滚旧插件前移除映射的 `renewal` 字段；旧版本使用严格映射校验，不能识别新字段。只热重载额度插件，不重启 Paseo 守护进程。
