# GitHub 订阅 Paseo 插件

插件独立位于本目录。用户操作说明见 [OVERVIEW.md](OVERVIEW.md)，完整方案及确认记录见 [技术方案](../plans/paseo-github-subscriptions.md)。不修改 Paseo 上游。

## 在线、离线与人工待办

人工待办支持人工回答完成后自动清理、自动代答答案展示与已读清理，以及跨主机检查后的停滞主会话提醒。提交中和结果未知的问题继续保留。规则见 [人工待办与停滞会话](OVERVIEW.md#人工待办与停滞会话)，界面复现与演示材料见 [待办验证](../plans/1704-presence-ui/README.md#待办清理与停滞会话验证)。

原方案迁移对照和交付验证见 [迁移清单](../plans/1704-source-migration.md)。本版加入晓晓神经语音（内置 `node-edge-tts` 合成，无需安装 Python，失败时回退系统语音）、提示音、冷却、持久成功回执、失败重试和按问题取消，以及扩展 0.4.0 的活动提示与权限审计（仅在 `approvalEnabled === true` 时自动点同意；未配对或配对无效立即置关，同步失败超过 3 分钟自动置关）。完整扫描确认问题结束后，未知结果也会结束，但不补记回答成功。验收和合并问题必须由用户本人确认。

离线代答需要明确推荐项，并检查整个问题及选项描述。涉及登录、验证、访问权限、资金操作，以及数据、文件、工作树、账号或环境的清理、释放、归档和改动丢弃时，保留人工待办并说明原因。“备份后释放”和“先审查再丢弃”也需要人工确认。代答记录的来源始终是插件自动代答，不能写成用户本人验收或授权。

## 兼容与安装

工具权限自动批准模块默认启用，处理本机 Paseo 会话的 Bash 等工具执行权限。插件加载时检查已存在的待批准请求，收到权限事件后立即检查，并每五秒补查和重试。人工提问、计划确认和模式变更保留人工处理。每次批准前重新读取会话，避免处理已经结束的请求。批准成功和失败均写入插件日志，不记录命令内容。在 `machine.json` 的 `modules` 中设置 `"providers.toolPermissions": false` 可关闭；修改后重载插件生效。该模块按主机运行，两台主机需要分别更新。

新建会话额度检查默认启用。确认账号报错、代理上游查询报错、本机用户的 Claude 账号未登录或登录已过期、额度用尽时，插件拒绝创建，并列出本机额度可用且不低于阈值的 Provider ID；若本机还有已启用且未读到额度的账号，也一并标为「本机额度未知账号（允许创建）」，避免调用方误判为额度不足。任一适用窗口低于阈值但还没用完时，本机还有达标的 Provider 就拒绝创建并列出它们，没有达标的才记录警告并允许创建；低于阈值的账号常在派发后几十分钟内用尽。提示文案显示原窗口名（例如 7d），不显示 effective。Cursor 的模型族窗口及有付费余额的账号跳过百分比阈值；Antigravity 按所选模型的模型族（Gemini 与 Claude/GPT）分别判定额度，未指定模型时仅当全部模型族均耗尽才拦截；内置 `antigravity` 额度源与 `antigravity-multi` 多账号均纳入判定，且未消费满额分组返回的 `1970-01-01T00:00:00Z` 占位重置时间不当作已过期窗口过滤。API Key、外部网关和独立系统用户的 Claude 账号不做登录检查。没有可判定的额度时，插件记录警告并允许创建。检查仅用于新建会话。可在 `machine.json` 中设置 `quotaGate.minRemainingPct`（默认 `1`，范围 `0` 到 `100`）；也可以用 `quotaGate.excludeProviders` 按机器豁免部分 Provider（模式以 `*` 结尾按前缀匹配，如 `codex*` 命中 `codex` 和 `codex-2`，其余精确匹配 Provider ID；命中的 Provider 不做额度检查、不读本机额度，默认空数组检查全部）。两台主机各自保存 `machine.json`，例如只放行 Mac mini 上的 Codex 时在该机写入 `"excludeProviders": ["codex*"]`。也可以在「开发自动化 → Provider 与账号」的「新建会话额度检查」卡片中选择本机某个 Provider，单独「停止拦截」或「恢复拦截」：保存立即生效、不需要重载插件；恢复被 `codex*` 之类通配模式放行的 Provider 时，模式会按本机现有 Provider 展开成精确项。或在 `modules` 中设置 `"providers.quotaGate": false` 整体关闭。修改后重载插件生效。

Provider 额度查询工具模块（`providers.quotaTool`）默认启用，通过 `agent.open.before` 向会话注入只读 MCP 工具 `provider_quotas`，并注册只读 RPC `providers.quotas.local` 与 `providers.quotas.fleet`。调用方无需指定主机，也不提供 `minRemainingPct` 参数（共享窗口低于 `1%` 判为 `blocked`，`1%` 及以上判为 `ok`）：工具并行采集本机与所有已配对在线主机的 Provider 额度、magpie 代理上游池及运行中会话数，离线或查询失败的主机显式报错；所有账号按不透明哈希键 `accountKey`（不含明文邮箱或凭据，身份无法确认时按主机隔离）跨主机去重。默认隐藏不可用/已耗尽账号与同一账号下的不可用主机条目（传 `includeUnavailable: true` 可查看全部）。输出格式、参数和额度来源见 [Provider 额度查询](docs/provider-quotas.md)。在 `machine.json` 的 `modules` 中设置 `"providers.quotaTool": false` 可关闭。

实现使用 `@getpaseo/plugin`、`@getpaseo/client`、`@getpaseo/protocol` 的 0.19.0 版本。最低宿主版本为 Paseo 0.18.2，支持与 0.19.0 混跑。GitHub 订阅使用 0.18.2 起支持的无发信会话排队。Antigravity 多账号模块复用 Paseo 内置 Provider 的 ACP 实现。Paseo 0.19.0 的 CLI 和守护进程要求 Node.js 22.16.0 或更新版本。

主实例的 `ops.hostCompatibility` 在加载时和每小时检查本机守护进程的握手版本，比较构建使用的 SDK 版本，并检查当前加载期间插件日志中的协议校验失败。升级通知包含来源主机、前后宿主版本和 SDK 版本。第一次观测以 SDK 为版本基准。状态和待投递通知保存在 `host-compatibility/`，同一次版本观察跨重载只生成一条告警。通过 `escalation` 投递，可用 `modules.ops.hostCompatibility` 关闭巡检。

控制台通过共用 store 每五秒读取一次 snapshot RPC。胶囊和侧边栏共用刷新，不要求用户打开插件页面。客户端使用 React Native 原语；TypeScript 不引入 DOM 库。

### 安装与更新

本机需要 Git、Node 和 npm。核对目标提交的 `paseo-plugin.json` 与正在运行的 Paseo 版本。确认 Paseo 配置的全局 `pluginsEnabled` 为 `true`。应用内置 CLI 位于 `/Applications/Paseo.app/Contents/Resources/bin/paseo`。

单机首次安装使用 `compat` 角色。从干净检出部署 `origin/main` 上的提交：

```sh
gh repo clone fliggy-travel-ai/paseo-develop-plugin
cd paseo-develop-plugin/paseo-github-subscriptions
git checkout --detach origin/main
npm ci --ignore-scripts
node --experimental-strip-types scripts/deploy.ts --role compat --ref HEAD --install --reload
```

现有安装更新时，先按[部署技能](../.agents/skills/plugin-deployment/SKILL.md)读取当前角色并试运行。两台 Mac 各装一份并保持提交一致，以便跨主机查询、语音、在场判定和待办汇总。默认安装目录是 `~/.paseo/local-plugins/github-subscriptions`。脚本保留本机配置和旧版本备份。安装后用 `paseo plugin ls` 核对状态，失败时读 `paseo plugin logs github-subscriptions`。按[验证技能](../.agents/skills/plugin-verification/SKILL.md#5-github-订阅问答待办心跳定时任务与容量)核对心跳面板，再按[功能地图](../docs/feature-map.md)验证已启用功能。

在 Paseo 侧栏打开「开发自动化」。问答模式、网页版 Claude、升级通知和子会话免提醒可在相应卡片设置。模块开关保存在本机 `machine.json` 的 `modules` 中。模块按[功能地图](../docs/feature-map.md)的默认值加载。直接改文件后运行 `paseo plugin reload github-subscriptions`，再调用 `modules.status` 核对。需要网页版权限、分组或额度时，按[浏览器扩展说明](browser-extension/README.md)安装和配对。GitHub 订阅默认启用影子模式，先核对记录，再由用户决定何时送达。

### 新建会话默认设置

确需设置 Provider 的会话默认权限与速度时，在插件源码目录运行：

```sh
node scripts/configure-provider-defaults.mjs
```

脚本备份 `~/.paseo/github-subscriptions/machine.json`，保留其他配置，合并 `agentDefaults` 并启用 `modules.providers.defaults`。可以传第一个参数指定离线验证文件。发现更具体的规则时，脚本保留该规则并提示检查顺序。多次运行只保留一份相同规则和最近五份备份。

- Codex 使用 `full-access` 和 `priority`，移除 `fast_mode`。
- Claude 使用 `bypassPermissions`，可替换默认 `auto` 或 `default`。
- OpenCode 和 GLM 启用 `auto_accept`。Qoder 使用 `yolo` 和 `auto_accept`。

脚本只写配置文件。授权修改后重载插件，创建测试会话，核对模式、速度和自动接受选项。Grok 的权限由自己的 `~/.grok/config.toml` 中 `[ui].permission_mode` 控制。设置 `always-approve` 后用临时文件测试确认，Paseo 的模式数为 0 时也要以实际执行为准。

## 事件与送达

- 默认组织为 `fliggy-travel-ai`，排除 `rea`、`dsh-superagent-prototype`、`hypit`、`content-wx`、`harness2`。新增组织仓库默认纳入。组织外或已排除的仓库，需要先在设置中显式纳入。
- 每仓库读取 Issue、对话评论、代码评论和最近 100 条 Actions runs。详情流支持分页、五秒重叠窗口、ETag 和十四天追读上限。首次启动只建立基线。
- `opened`、`comment`、`review_comment`、`state` 可按仓库或具体对象匹配。整仓库 `ci` 只监听默认分支；`push`、`review` 需要指定 PR，仓库范围选择会返回明确错误。
- 已跟踪 PR 每五分钟补读详情和评审，每十分钟核对 CI；默认分支每十分钟核对 CI。这些核对用于补充列表更新信号，可能增加请求数。额度偏低、429 或额度耗尽时降速，按重置时间恢复。
- CI 使用 Actions runs、jobs 和提交状态，不调用 `check-runs`。同一 `workflow_id + event` 分组下优先取最新的非 `cancelled` 运行，仅当该组全部为 `cancelled` 时才取最新的 `cancelled`。首次观测即存在失败项（如新订阅或丢失来源状态重启）会发出一次 `failed`，带已保存状态正常重启不重复发送；新提交出现同名失败、恢复后再次失败、取消后重订都有独立事件编号。
- 同轮按会话合并。通知头标明订阅目标与事件类型，单条一行，保留事件链接和外部内容待核实声明。通知最多展开二十条、总长小于四千字符，超出部分给出数量和读取提示。送达记录保留全部事件编号。运行状态、排队、发送确认和重启行为见 [GitHub 订阅送达](docs/github-delivery.md)。
- 失败最多尝试三次；重试沿用相同编号和正文。结果未知时停止自动重发并记录原因。提供方设置「跳过本轮」时直接跳过，不等待空闲。
- 订阅工具描述提示会话使用 `gh issue comment` 或 `gh pr comment` 发评论时，从 `PASEO_AGENT_ID` 读取当前会话 ID，在正文末尾另起一行添加 `<!-- paseo-ghsub agent=<当前会话ID> -->`。只过滤写评论的会话，其他订阅者仍能收到。插件不再提供评论发布工具；未按格式加标记的评论照常送达。
- 每个会话最多五十个 Issue/PR、五个整仓库订阅，全机最多一千条。归档立即清理；关闭三天后到期，重开取消到期；十四天无事件清理。

## 设置、凭据与状态

默认目录为 `$PASEO_HOME/github-subscriptions`，测试可用 `PASEO_GHSUB_STATE_DIR` 覆盖。目录权限 0700，文件权限 0600。

| 文件 | 内容 |
| --- | --- |
| `github-token` | 独立令牌文件；不从守护进程的 GH_TOKEN 读取 |
| `state.json` | 版本、偏好、订阅、来源游标、去重、事件、送达和评论登记 |
| `quota/membership-renewals.json` | 本机 Claude 会员续费日和时间，按额度模块识别的账号邮箱索引。原子替换。无法读取或格式无效时，设置页报错并保留文件。 |
| `quota/jobs.json` | Claude 会话待继续任务及其重置时间、会话快照时间和发送阶段。到点发送前核对快照时间和会话最后一条消息。 |
| `quota/detections.json` | 已识别额度用尽、还没排上继续任务的 Claude 会话（会话 ID、检测时间、原文中的重置时间），供输入框上方的额度标签使用。原子替换。损坏时报错并保留原文件，本次只在内存中记录。规则见 `docs/answer-usage-modules.md`。 |
| `capacity/samples/YYYY-MM-DD.jsonl` | 双窗口余额、按主机和会话区分的阶段、预测误差与账号校准。空闲非主会话可记录为 `idle`。回退旧版本时保留含该阶段的采样文件，旧版本遇到无法读取的阶段会退回旧算法。权限 0600，按 UTC 日期分段，保留 8 天且最多 20 MiB。 |
| `escalation/target-alerts.json` | 按排序后的候选会话编号集合记录，避免同一组幕僚长候选重复告警。 |
| `escalation/state.json` | 升级通知的队列和去重记录。可解析重置时间的主会话额度错误在首次入队时保存去重键。升级记录已结束的待投递事件在下一次重试时丢弃，`events.jsonl` 写 `outbox-closed`。连续投递失败的计数只在内存中，不写这个文件。幕僚长会话通道发送报错（结果未知）的事件移出队列，`events.jsonl` 写 `delivery-unknown`。 |
| `web-requests.json` | 云端网页作答审计记录（最多保留最近 300 条，仅保存自由文本长度与 SHA-256，不存原文） |
| `browser-usage.json` | 浏览器环境 `claude.ai` 额度记录、AdsPower 名称解析缓存与可选 AdsPower API key（权限 0600，key 不写日志、不返回前端，前端只显示“已配置/未配置”，支持清除与重新填写，环境变量作为后备；要准确显示环境名称需在扩展选项页填写一次环境序号，单环境自动识别只在单个活跃环境且单个扩展上报时生效） |

`state.json` 通过串行事务和原子替换保存。来源游标与待发登记一起提交，避免游标先推进而漏发。待发记录包含事件快照，最近事件列表裁剪不影响重试。坏状态文件会报错并保留原内容。

最近事件保留七天、最多五百条；完成的送达记录保留十四天、最多五千条；待发记录不按数量裁剪。去重与评论登记保留十四天。切换到影子模式会把已有待发记录转为影子记录，切回实发不会补发这些记录。停用期间不轮询；重新启用后按保存的游标追读并受消息摘要上限约束。

令牌保存前请求 GitHub `/user` 验证。请求仅发往 `api.github.com`，拒绝重定向、跨主机分页和 `/notifications`。客户端令牌输入为密文，保存成功后清空；RPC 快照、日志、状态文件不包含令牌。令牌文件本身是权限受限的本机文件，未声称由系统钥匙串加密。

## 模块、机器配置和两个实例

服务端入口 `index.server.ts` 只做组装：读机器配置，建共享守护进程连接和服务，注册模块。

- **模块**：`server/modules/<名称>/index.ts` 导出一个 `Module`，加到 `server/modules/index.ts` 的 `MODULES`。每个模块的注册单独捕获错误，失败只停这个模块；处理函数、钩子和 Provider 回调在模块的异步上下文中运行。进程级 `unhandledRejection` 和 `uncaughtException` 按模块记录，不让插件进程退出。RPC `modules.status` 返回每个模块的状态（运行、关闭、出错和原因）。
- **慢调用**。钩子和定时任务超过 5 秒时写一行日志，`modules.status` 的 `lastSlowCall` 返回类型、名称、耗时和时间。本次加载尚无慢调用时省略该字段。会话归档清理、权限扫描、轮次事实补读、升级通知和子会话事件转发的钩子先回 IPC 回执，随后执行原工作。新建会话的额度判定最多等 3 秒，按已有的额度未知规则处理。会话打开时的任务概览工具注入最多等 2 秒。Paseo 0.18.2 和 0.19.0 的 IPC 超时均由守护进程设为 30 秒。
- **共享连接**：`server/core/daemon.ts` 的 `SharedDaemon`，用法 `const { paseo, client } = await context.services.daemon.ready()`。守护进程启动初期 `paseo.pid` 没有监听地址，连接最多等 60 秒；失败后下次调用重试。不要在模块中另开本机连接。
- **机器配置**：`~/.paseo/github-subscriptions/machine.json`（可用环境变量 `PASEO_GHSUB_MACHINE_CONFIG` 指定），样例见 `config/machine.example.json`。同步读取。`modules` 写模块开关；其他键是各模块登记的区块（模块定义中的 `config: { section, spec: { schema, fallback } }`）。一个区块不合法只停用依赖它的模块。没有文件时全部用默认值，默认值等于整合前的行为。
- **两个实例**：角色由 `shared/instance.ts` 决定。仓库中为 `null`（兼容模式：按 main 处理并保留云端会话）。部署脚本在部署目录中写入 `'main'` 或 `'provider'`：
  - `main`（安装 ID `github-subscriptions`）：页面和除 Provider 以外的全部模块。云端程序写死调用这个 ID，所以主实例保留云端会话的 RPC 并转给 Provider 实例。
  - `provider`（安装 ID `dev-automation-providers`）：只注册 Provider 模块，状态写到 `~/.paseo/github-subscriptions/providers/`，不注册任何界面。
- **部署**：`node --experimental-strip-types scripts/deploy.ts --role main|provider|compat --ref <标签或提交> [--install] [--reload] [--keep-backups <数量>]`。加 `--reload` 时直接重载，`--resume-interrupted` 仍可用于旧命令。
  -脚本记下这些会话的 ID、标题、Provider 和状态，照常替换。执行重载命令前再读一次：这时已自己结束本轮的会话不发消息，输出中标为“重载前已自己结束本轮”；这时才开始运行的会话也记下。重载后读回记下的会话，最多等 30 秒。重载前在运行、重载后不在运行的会话算被打断。脚本在重载命令前用 `paseo provider ls --json` 记下各 Provider 的状态，重载后等这些会话的 Provider 恢复，最多等 120 秒：重载前是 `available` 的要回到 `available`；重载前就不是 `available` 的（有的 Provider 长期显示 `error` 却能运行会话），回到重载前的状态即可。到时仍没有恢复的 Provider，其会话不发消息。然后给被打断的会话各发一次“插件重载打断了上一轮，请从中断处继续。”。之后再读回，最多等 60 秒，逐个输出结果和每次发送的记录：已恢复运行、已发送但未见运行、确定没送达、发送结果未知、Provider 没有恢复可用（不发）、仍在运行（未打断，不发）、读不到（不发）。之后照常验收定时任务工作区模块。
  - 发送出错时按 `paseo agent send --json` 的报错区分两种结果。确定没送达：连不上守护进程，或守护进程回复不接收这条消息（例如会话还不能加载）。这时读回会话，仍不在运行就重发一次。结果未知：请求已发出但等回复超时、连接中途断开、回复格式不对，或报错读不懂。这时不重发，由人工查看。插件重载后不是 `running` 时不发消息，列出这些会话留给人工处理。有会话没有确认恢复时退出码为 3（插件状态异常时仍为 1）。
  - 已知限制：Paseo 的会话记录没有本轮结束原因。在第二次读取和重载命令之间（约 1 秒）自己结束本轮的会话，也会收到一条继续消息。
  - `--dry-run` 列出重载后可能需要继续的会话。正式部署结束时，脚本检查系统临时目录中的检出是否注册为 Paseo 项目或工作区。发现匹配项时打印清理命令。
  - 目标目录的现有角色与目标角色不同时停止；确认变更后可加 `--change-role`。`compat` 保持角色文件为 null。新版本放到位后按修改时间从新到旧保留最近 3 份 `.prev-*` 备份（可用 `--keep-backups` 或 `PASEO_DEPLOY_KEEP_BACKUPS` 调整）并删除多余备份。
- **模块告警**：`modules.status` 中每个模块可带 `alert`（可选字符串），表示模块运行中需要用户处理的问题。包含收尾通知、容量和换号通知的连续投递失败，以及[完成通知空转](docs/finish-loop.md)。模块用 `context.alert(() => 文案 | null)` 登记，运行时返回。
- **提交前扫描**：`npm run scan`（已包含在 `npm run check`），命中邮箱、Apple 隐藏邮箱、webhook 地址或令牌格式时失败。测试数据所在行写 `scan-allow`。

## 任务概览模块

主会话任务概览（fliggy-travel-ai/deepseek-harness#2643）由三个主实例模块组成。三个模块都默认开启，两台主机都运行。用户行为见 OVERVIEW「主会话任务概览」，推导和告警规则见 [docs/task-overview.md](docs/task-overview.md)。

| 模块 | 职责 |
|---|---|
| `taskOverview.sessions` | 订阅已登记需求关联的会话和最近活动的带标签会话的时间线，采集待办、活动时间、失败计数、最后回复和上下文；提供主机间 RPC 和本机服务 `MainServices.taskOverviewSessions` |
| `taskOverview.registry` | 给主会话注入 `task_overview_register`、`task_overview_update`、`task_overview_get`；保存需求文件；汇总两台主机的会话事实并推导视图；写事件；读主会话登记的合并请求状态 |
| `taskOverview.alerts` | 上下文和卡住告警；主会话登记的「需要你」进入人工待办并播报。依赖 `taskOverview.registry`，它没运行时本模块启动失败 |

关闭：在 `machine.json` 的 `modules` 中把对应模块设为 `false`。关闭 `taskOverview.sessions` 时，登记模块对本机会话降级为只读快照（没有待办和最后回复），本机标“部分数据”。

### `machine.json` 区块

`taskOverview`：登记模块和告警模块共用，定义在 `server/modules/task-overview-registry/config.ts`。

| 字段 | 默认 | 含义 |
|---|---|---|
| `stuckMinutes` | 15 | 运行中会话多少分钟没有活动算卡住 |
| `smartZoneTokens` | 500000 | 停派新工单门槛；窗口未知或按输入估算时也用于交接 |
| `contextWindowFraction` | 0.8 | 已知窗口上限时，占用达到上限的这个比例也算接近 smart zone |
| `unknownReviewMinutes` | 45 | 上下文未知的会话运行超过这个时间，提示人工检查 |
| `loopFailedCalls` | 3 | 同名工具连续失败且错误相同的次数 |
| `loopCompactions`、`loopCompactionWindowMinutes` | 2、30 | 时间窗内压缩上下文的次数 |
| `activePollSeconds` | 10 | 有界面订阅时重新推导的间隔 |
| `idlePollSeconds` | 60 | 没有订阅时后台推导、写事件的间隔 |
| `prPollMinutes` | 5 | 读合并请求状态的间隔 |
| `prMinRateRemaining` | 500 | GitHub 剩余请求数低于它时跳过合并请求读取 |
| `remoteTimeoutMs` | 5000 | 读另一台主机会话事实的超时 |
| `retentionDays` | 14 | 需求收尾（工作区名阶段为「已完成」）后保留需求文件的天数，过期后删除 |
| `alertContext`、`alertStuck`、`needYouSpeech` | true | 告警和播报开关 |

`taskOverviewSessions`：采集模块专用。

| 字段 | 默认 | 含义 |
|---|---|---|
| `maxSubscriptions` | 60 | 同时订阅时间线的会话数上限。超出时先跟踪运行中的会话，再按最近活动排序 |
| `recentActivityDays` | 3 | 只按 `need`/`issue` 标签跟踪的会话，最近活动要在这么多天内。已登记需求关联的会话不受这个限制 |

Provider 已停用或不可用的会话不订阅、不补读、不记日志，会话事实标 `providerUnavailable`。同一个会话的同一种读取失败，日志只记一次。规则见 [docs/task-overview.md](docs/task-overview.md#4-会话事实采集)。

区块不合法时只停用依赖它的模块。

### 需求文件

- 位置：`$PASEO_HOME/github-subscriptions/task-overview/needs/<需求单号>.json`，只在主会话所在主机。目录 0700，文件 0600，原子替换写入。
- 内容：`version`、`revision`、需求字段、工单、关联、登记的状态、交接、验收轮次、按仓库阶段、退回、兜圈子登记、告警记录、`opId` 去重记录、事件（最多 500 条）、各设备的默认选中记录。
- `revision` 只在主会话用工具写入时加 1。插件推导写入事件、`lastStage`、`closedAt`、告警记录和默认选中记录时不改。
- 收尾：工作区名阶段为「已完成」时写入 `closedAt`；`closedAt` 超过 `retentionDays` 后删除文件。
- 默认选中记录的键是“工作区:设备”。设备键由客户端生成，保存在客户端本地存储。
- 文件损坏时：报错并保留原文件，停止写这个需求，界面显示原因。修好文件后立即恢复，不需要重载。
- 会话事实只在内存中，不写盘。

### RPC 和订阅

| 名称 | 类型 | 用途 |
|---|---|---|
| `task-overview.view` | RPC | 右侧栏的完整视图，输入 `workspaceId` |
| `task-overview.watch` | 订阅 | 订阅开始时先推完整视图，然后保持连接，之后视图变化时推。Paseo 重连后自动重新订阅 |
| `task-overview.events` | RPC，只读 | 复盘读取事件，输入 `need`、可选 `since`。在 `scripts/rpc-lib.ts` 的允许列表中 |
| `task-overview.session-facts` | RPC，主机间 | 读本机会话事实，输入 `agentIds`、可选 `need` |
| `task-overview.mark-explorer-default` | RPC | 界面记下“本设备已为这个工作区自动选中过”，键为“工作区:设备” |
| `task-overview.request-link` | RPC | 界面“补关联”：只给主会话发消息，不改数据 |

RPC 名只能用小写字母、数字、点和短横线（Paseo 的命名规则），所以前缀是 `task-overview.`。模块 ID 不受这条规则限制。

### 两台主机一起升级

两台主机的插件要部署同一提交。原因：

- 人工待办增加了待办类型 `need`，旧版插件不认识，跨主机读取待办总览会失败。
- 另一台主机是旧版时，没有 `task-overview.session-facts`。任务概览只能读对方的会话快照，标 `old-plugin`，卡片写“这台主机未安装新版插件”，没有待办和最后回复。

部署影响：自动选中记录的键改为“工作区:设备”后，旧记录不再匹配。部署后，已自动选中过的主会话工作区在每台设备上会再自动选中一次。

### 守护进程联调

`npm run test:daemon` 中包含任务概览会话事实的核对：固定 Provider 的 `todo` 指令输出一条待办和一次上下文用量，联调读回待办、上下文、活动时间和最后回复。

联调要监听本机端口，隔离用户的会话不能监听本机端口。所以联调必须在主会话工作区的 Paseo 终端中运行。

## 开发检查

在本目录执行：

```sh
npm run check
npm run check:paseo
npm run vendor:check
npm run test:daemon
```

`check` 包含类型检查与单元测试。`check:paseo` 先核对 `@getpaseo/*` 依赖已按声明的版本安装，缺失或版本不符时直接报错并提示先运行 `npm ci --ignore-scripts`，不再继续构建。隔离联调用临时 PASEO_HOME、独立端口、固定提供方与网络夹具；没有真实模型调用，没有真实 GitHub 请求。测试结束只停止自建守护进程，并删除临时目录。联调最后一行打印通过项数和失败项数；有失败项时退出码为 1。联调在第一个失败项停止，这时后面的检查没有执行，不计入两个数字。

在同时运行多个会话的 Mac 上，可以用 `PASEO_TEST_CONCURRENCY=3 npm run check` 限制单测并发。

提交保留检查汇总、复现脚本和必要实测记录。下表中的 daemon 原始报告、日志及界面 `out/` 均为本地输出，不随源码提交；可按复现说明重新生成。

| 材料与本地输出 | 范围 |
| --- | --- |
| `validation/summary.json` | 类型检查、七十三项测试、隔离联调、组件预览与安装包检查的汇总和边界 |
| `validation/daemon/latest-result.json` | 真实隔离守护进程加载、工具注入、RPC、送达幂等、重载、重启和归档 |
| `validation/ui/out/results.json` | 实际客户端组件在 React Native Web 预览中的八十四项交互与布局检查 |
| `validation/ui/out/gifs/` | 胶囊取消、跳转、两个会话、窄屏面板、令牌和设置流程 |
| `validation/ui/out/shots/` | 宽窄布局、深浅主题、空状态与错误状态截图 |
| `validation/gh-self-comment-20261106.json` | 真实 GitHub 评论读回、会话标记识别和发布会话自通知过滤 |

界面预览说明与复现命令见 [界面验收](validation/ui/README.md)。该预览使用真实客户端组件、假宿主和假 RPC，主题颜色为近似值，不能代替原生 Paseo 的生产验收。Mac Mini 已验证从胶囊进入全局页；用户报告的重复弹层尚未复现，根因待确认。手机系统面板、真实胶囊排序、MacBook 原生界面和二十四小时影子观测仍需验证。

## 账号额度与问题答复模块（#1737 第二期）

`usage.claudeAccounts`、`answer.quietChildren`、`answer.escalation` 三个模块和 `core/session-roles`（主会话 = 置顶工作区中的会话，与父会话同工作区的子会话除外）。默认关闭，在 `machine.json` 的 `modules` 中打开；区块 `claudeAccounts`、`quietChildren`、`escalation` 见 `config/machine.example.json`。行为变化、旧状态迁移（只复制）、旧插件保护和已知限制见 [docs/answer-usage-modules.md](docs/answer-usage-modules.md)。

## 原型复用边界

`server/vendor/dsh-superagent` 由 `scripts/vendor-sync.ts` 从仓库根目录留下的三份源文件生成，只调整导入并记录 SHA-256。`shim.ts` 是本插件适配层。这三份源文件变更后，运行 `node --experimental-strip-types scripts/vendor-sync.ts` 再检查差异。

事件格式、CI 摘要与 `readGithub` 复用这三份纯函数；GitHub 请求通过本插件的 fetch 适配器执行。安装包只包含客户端、服务端、共享定义和用户说明，不包含夹具、截图及开发依赖目录。

## 云端会话 Provider

插件同时提供 `cloud-session` Provider：云端会话按稳定编号对应 Paseo agent，推送时间线，并接收面板消息和子会话通知。代理所有 Paseo MCP 工具；调用 `create_agent` 时调用方必须显式提供 `settings.modeId`。注册标题由云端提供，之后可由会话改名。

代理只使用 daemon 在会话打开时提供的本机 Paseo MCP 地址及请求头；注册和恢复通过本机 Paseo daemon 客户端完成。地址和凭据只保存在内存，不由云端选择。云端会话模块与 GitHub 订阅的初始化独立。 导入时按云端工作目录的最后一段匹配本机项目名称，优先选择有未归档工作区且目录存在的项目；没有匹配时使用存在的 `fallbackCwd`，否则使用本机用户主目录。

新注册的云端会话创建独立本地工作区并尝试置顶；已注册会话沿用现有工作区。权限与提问可映射到 Paseo 原生请求，云端工具结果会关闭请求。

云端 `AskUserQuestion` 提问统一接入在线离线问答体系：在线时语音提醒并等待人工回答，离线时只选明确推荐项（沿用验收、合并、登录、资金与清理拦截）。人工可在插件人工待办或 Paseo 原生提问界面选择单选、多选、多题及填写“其他”自由文本；回答经 `answerWebRequest` 转交已配对浏览器扩展，在唯一打开该会话的 claude.ai 页面复核并逐页点选提交。云端会话的网页提问在同步到 Paseo 前也不由网页侧自动代答，已有对应云端提问时隐藏网页副本。人工回答不按关键词拦截，自动代答仍按离线规则拦截。

云端权限请求在 Paseo 里只作显示，不在 Paseo 侧点击网页；由浏览器扩展在 claude.ai 页面自动点击“Allow once”（含打开“More allow options”菜单点击“Allow once”，永不点击“Always allow”）。已知限制：经 Paseo 原生界面作答多选题时，若“其他”文本恰好等于某个选项标签，会被当作选中该选项（插件人工待办无此限制）。

收件队列仅存于内存：插件或 daemon 重启后未确认消息丢失，不自动对账。支持联系信号的云端会话在失联达到阈值后结束轮次；旧程序不使用该兜底。面板的停止按钮对 Paseo 开启的这轮不起作用。插件重启时，如果云端正在重试消息确认，序号可能错位并删除新到的消息。真机端到端验收需另行进行。

本机可使用 `node --import ./tests/resolve-js-to-ts.mjs --experimental-strip-types scripts/rpc.ts capacity.snapshot '{}'` 调用主实例。脚本只允许 `capacity.clear-review`、`dispatch.finalize` 和已登记的只读快照方法；输出隐藏主机地址和凭据字段。

等到某个时刻再做的事（例如等额度重置后再核对）：`node --experimental-strip-types scripts/wait-until.ts <带时区的 ISO 8601 时间>`。时间结尾必须是 `Z` 或 `±HH:MM`，不带时区时报错退出（退出码 2）。脚本到时返回，开始和结束时都打印 UTC 时间和本机时间。

问答模式远程切换（总控只能用 paseo CLI 连 Mac mini 时）：仓库根目录 `paseo.json` 登记了 `presence-offline`、`presence-online`、`presence-auto`、`presence-status` 四个工作区脚本，调用部署目录的 `scripts/presence-mode.ts`，只改 `mode`，其余设置保持。命令：`paseo script start presence-offline --host <Mac mini> --workspace <Mac mini 上本仓库的工作区>`，再用 `paseo script ls --host <Mac mini> --workspace <同上> --json` 读该脚本的 `exitCode`：切换脚本 0 = 读回一致，1 = 失败；`presence-status` 20 = 判定在线，21 = 判定离线，22 = 未知。

`cloudSession.offlineMinutes` 默认 120，最少 60。新云端程序每分钟发送空时间线作为联系信号。插件只对收到该信号并持久化标记的会话执行失联兜底：两小时没有联系时结束运行中轮次并撤下待答请求，提醒在网页核对。现有浏览器扩展没有可靠的归档或不存在信号，不把页面关闭或读取失败视为归档。可信云端调用方可用 `cloud-session.ended` 明确报告归档或不存在。新心跳需要更新云端程序；旧程序没有周期联系，未收到信号的会话保留原有存量请求对账规则，不会因失联超时结束轮次。Mac mini 自身停机或断网超过两小时后，恢复时可能将已标记会话按云端失联处理。

## 主会话换号

Paseo 0.19.0 通过守护进程队列在同一会话切换 Provider。模式与状态读回见[容量与换号说明](docs/answer-usage-modules.md#主会话收尾与容量)。在测试主机运行 `node --experimental-strip-types tests/daemon-provider-switch.ts`，用隔离守护进程验收排队、答复后切换和撤回。
