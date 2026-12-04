# 开发自动化

插件沿用 `github-subscriptions` 标识。侧边栏入口为「开发自动化」，包含概览、问答模式、浏览器分组、GitHub 订阅、人工待办和最近动作。

## 在线与离线问答

「问答模式」统一登记 Paseo 原生提问和已配对浏览器里的 Claude Code 提问。插件不自动代答（不选推荐项）；代答由总控（Grok）按用户选择画像决定。

- 自动：读取所有已连接主机的手机蓝牙在场状态。任一主机识别到手机即在线；所有主机都识别不到即离线（不播报语音，通知总控）。
- 在线：在所选主机语音提醒，提问进入人工待办并按时段规则升级通知总控。
- 离线：不播报语音提醒，提问进入人工待办并按时段规则升级通知总控。

自动模式读取 `~/.claude-guard/proximity-state.json` 和 `auto-answer.flag`。单台主机状态超过两分钟、没有有效信号、两份状态尚未同步、没装采样器或连不上时，这台主机按“没识别到”处理，不能算在线；合并后没有任何主机识别到手机就判为离线。主机只能看到已与它配对的设备。有效手动覆盖优先。跨主机读取和语音使用已有 Paseo 主机连接，两台主机都需要安装本版插件；断连时显示原因。

在「问答模式 → 蓝牙锚定设备」中刷新设备列表，选择随身手机或手表。设备来自所选的来源主机；列表显示地址末尾、连接状态和信号强度。也可以输入系统蓝牙列表中的完整名称。同名设备有多台时，应从列表按地址选择。暂时未发现设备时保留原选择。

选择保存到来源主机的 `~/.claude-guard/proximity-target.json`。来源主机需运行本仓库 `scripts/proximity-away.py` 采样器，且与 Paseo 使用同一 macOS 用户。采样器每 30 秒读取目标；切换设备后重新累计时间，信号持续不低于 −78 dBm 60 秒判为在线，持续不高于 −88 dBm 120 秒判为离线。新设备尚未形成稳定判定、没有信号或配置版本不一致时保持未知。设备显示「已连接」不代表系统提供了信号强度。

人工待办显示来源、会话名称、问题和选项，支持单选与多选。原生提问在待办卡片上提供「打开会话」按钮；网页回答核对会话、问题内容和有效期，「已提交」表示扩展已操作页面，不能证明 Claude 已处理。结果未知时不自动重试。暂停或切换模式会取消尚未下发的网页回答。登录、两步验证和安全验证仍由用户处理。

## 人工待办与停滞会话

人工待办保留未回答、正在提交和结果未知的问题。已回答的问题在下次持久化时自动清理；网页回答需要扩展完整读取同一会话，确认问题已消失后才移出。关闭标签页、读取失败或只点击提交都不作为完成证明。

涉及每日/每周/每月周期任务、复盘审阅、本机现场确认、最终验收、登录验证、资金操作和破坏性清理的问题会标记为仅限用户本人确认（`ownerOnly=true`）。合并与发布不标记为 `ownerOnly`。完整扫描确认原问题已经结束后，未知结果会转为已处理。

「网页等待处理」展示已配对网页的等待输入或用量限制提示及最后消息。只采用最近九十秒的状态；已有问答的网页不重复显示。网页后台子任务和监听仍需打开原会话核对，不自动续推或换账号。

## 语音提醒

语音沿用原方案的 Glass 提示音、晓晓中文神经语音和三分钟冷却。插件内置 `node-edge-tts` 直接合成神经语音，无需安装 Python；仅在内置合成失败且显式配置 `ASKUSER_PYTHON` 或存在专用 `~/.claude-guard/speech-venv/bin/python3` 时尝试 Python `edge_tts` 回退（绝不调用系统 `/usr/bin/python3`），神经语音仍失败时回退到系统 Flo 语音。可用 `ASKUSER_VOICE` 指定声音，并沿用来源主机的代理设置。重新部署时保留整个 `~/.claude-guard` 目录。

只有语音播放进程成功退出才记录已提醒。提示音成功不算语音成功；失败保留原因，三分钟后可以重试。成功记录保存在来源主机，插件重启后不重复提醒同一道题。播放历史区分神经语音、系统语音、失败和取消。

关闭语音、暂停、切换模式或声音主机、问题结束时，会取消对应提醒。跨主机播放超时也会发送取消；来源主机断连时无法保证立即停止，界面会保留失败原因。插件只能确认播放进程的结果，不能确认用户实际听到声音。

「停滞主会话」显示本机未归档、没有父会话标签的主会话。主会话没有活动轮次和待处理请求，跨主机子孙会话与提供方子代理都不在工作，且整个会话家族没有有效 GitHub 监听或定时唤醒任务时，才列入待办。卡片显示最后一条助手消息，支持打开原会话；恢复工作或监听后自动移出。任一来源主机或子代理读取失败时显示错误，不把读取失败当作停滞。

## 浏览器自动同意与分组

配套浏览器扩展安装后按网页会话名称自动分组；仅当已完成本机 Paseo 配对且 `approvalEnabled === true` 时，才自动点击 Claude Code 网页权限窗口的同意按钮。未配对或配对地址格式无效时立即将 `approvalEnabled` 置为关闭并停止点击；同步连续失败超过 3 分钟时自动将 `approvalEnabled` 置为关闭。每个浏览器环境有独立身份；同名会话使用会话编号后缀区分。详细操作见 [扩展说明](browser-extension/README.md)。

扩展保留人工改名。如需让分组使用 Paseo 会话名称，可在高级设置中配对同一台电脑的 Paseo 插件。桥接仅监听本机回环地址，端口冲突时可在控制台改端口。名称同步默认关闭，不影响扩展独立分组。

自动点击根据网页可见按钮和权限文字识别弹窗，网页结构变更可能影响识别。扩展选项提供自动点击开关，并受本机 Paseo 同步状态控制（只有 `approvalEnabled === true` 才点击）。网页提问与自动点同意均需完成一次 Paseo 配对；配对后网页提问出现在人工待办，并接入升级通道按时段规则通知总控（插件不代答）。未配对时仅保留独立分组功能，不自动点同意、不上传问题。

## 暂停与恢复

「暂停 Paseo 模块」暂停问答处理、Paseo 名称同步和 GitHub 监听。浏览器扩展的自动点击需在扩展选项中关闭；停用扩展可同时停止点击和分组。某个 Paseo 模块失败时，其余模块仍更新。「恢复本页暂停前状态」仅在当前页面保留恢复点；关闭页面或刷新后，可分别启用所需模块。暂停不删除标签组。

## GitHub 订阅

GitHub 订阅插件每 60 秒检查一次仓库变化，把会话订阅的事件发给本机 Paseo 会话。默认使用影子模式：记录事件和匹配结果，不发送消息。

在「开发自动化」中打开「GitHub 订阅」，可查看订阅、最近事件和监听状态。在设置页保存 GitHub 令牌，检查「给会话注入 MCP 工具」已开启。令牌单独保存在本机权限为 0600 的文件中，界面只显示前缀、账号和额度。

会话可调用 `github_subscribe` 订阅仓库或具体 Issue/PR。订阅后，输入框上方显示 GitHub 胶囊。点击胶囊可查看或取消本会话的订阅。全局订阅页可按仓库或会话分组，并打开对应会话。

整仓库默认接收新建、关闭或重开，以及默认分支的 CI 失败和恢复。新提交和评审需要指定 PR。具体 Issue/PR 默认选择所有适用事件。`github_read` 可读取详情、评论、评审和 Actions CI；评论与评审支持分页。会话使用 `gh issue comment` 或 `gh pr comment` 发布用户已授权的评论时，按订阅工具描述在正文末尾添加当前会话标记，防止自己的评论通知自己。

确认影子事件正确后，在设置页关闭「影子模式」并保存。同次发现的事件按会话合并，每个事件显示一行摘要和原链接。会话空闲时立即送达。正在执行命令、等待提问或审批时，推送按到达顺序排队。读不到当前状态时，事件页显示等待原因并保留队列。

「工具间补送」适用于 Codex 家族（`codex`、`codex-2` 至 `codex-5`），在当前轮次没有运行工具、提问或审批时补送。其他账号默认等本轮结束。可把 Codex 设置为「本轮结束后」。对白名单外的提供方，「跳过本轮」适用于已确认没有运行工具或待答提问的忙会话。

Mac mini 和 MacBook 各自保存设置、令牌和订阅。每台机器只向本机会话发送。取消订阅立即生效；归档会话会取消本会话订阅。关闭的 Issue/PR 三天后到期，期间重开会取消到期时间；连续十四天没有事件的订阅会清理。

## 云端会话

内置 `cloud-session` Provider 将云端会话映射为 Paseo agent，接收时间线并将面板提示和通知排队交给云端。它代理全部 Paseo MCP 工具，`create_agent` 的 `settings.modeId` 由调用方明确提供。注册与恢复使用本机 daemon，MCP 转发只连接 daemon 提供的本机 Paseo MCP 地址；凭据仅保存在进程内。

队列不持久化，插件或 daemon 重启会丢失未确认消息。新云端程序每分钟发送联系信号；收到过联系信号的会话，在运行中轮次或待答请求两小时没有云端联系时，插件结束轮次、撤下请求并提示到网页核对。旧程序保留原有的存量请求对账规则。可在机器配置的 `cloudSession.offlineMinutes` 调整阈值，最少 60 分钟。Mac mini 停机或断网超过阈值后，恢复时也可能触发失联处理。GitHub 订阅与云端会话各自初始化。

## 浏览器环境剩余额度

额度区域按启用的云端 Provider 展示对应的 `claude.ai` 5 小时窗口和每周窗口剩余额度及重置时间：有几个启用的云端 Provider，就有几张额度卡。浏览器扩展仍负责读取网页上的额度。条目名称优先由插件服务端通过 AdsPower 官方本地 API（默认 `http://127.0.0.1:50325`，可通过配置或环境变量覆盖）查询当前浏览器环境在 AdsPower 中的名称：可在插件“额度设置”中填写 AdsPower API key（只保存在本机权限 0600 的插件状态文件中，不写日志，不返回给前端，前端仅显示“已配置/已配置（来自环境变量）/未配置”，支持清除与重新填写，并保留环境变量 `PASEO_ADSPOWER_API_KEY` / `ADSPOWER_API_KEY` 作为后备来源）；要准确显示环境名称需在扩展选项页填写一次环境序号，单环境自动识别只在本机单个活跃环境且单个扩展上报时生效；读不到名称时按顺序回退显示环境序号、`user_id` 或扩展上报的环境名称，查询失败时在额度详情中显示具体原因（连接失败、需要在额度设置填写 AdsPower API key、API key 无效，请在额度设置重新填写、被限流、未找到环境）。扩展在每个已配对浏览器环境中保持一个后台 `https://claude.ai/settings/usage`（跳转到 `/new#settings/usage`）用量页面标签页，每 10 分钟刷新该标签页并在页面加载完成后只读页面显示的额度比例与重置文字，每分钟通过本机 `/usage` 路由上报当前状态。用户把该用量标签页切走、改地址或关闭时，扩展不强行改回，下一轮读取时另开一个后台用量页面标签页。浏览器未打开、通道关闭、未登录或读取失败时，面板保留并展示上一次同步的额度、环境名称与相对同步时间，超过三天未连接的环境自动移除。扩展不构造 `claude.ai` 请求，不点击任何页面，不刷新业务会话标签页，不切换账号，也不修改网页设置。

## Claude 账号额度、升级通知和子会话免提醒（#1737 第二期）

三个模块默认关闭。行为、配置和迁移见 `docs/answer-usage-modules.md`。主会话是置顶工作区中的会话，但与父会话同在一个工作区的子会话除外（Paseo 0.17 起子会话默认建在调用方工作区；父会话已归档时按接班处理，仍算主会话）。置顶工作区里的子会话只清除它自己的待查看，不按工作区清除。停滞会话、子会话免提醒、升级通知和事件转发使用同一判定。

Claude 会话额度用尽后，输入框上方出现额度标签，例如“额度 · 2小时05分后继续”或“额度 · 未开自动继续”。还没确认重置时间、只有提示消息中的时间时，标签写“额度 · 预计 2小时05分后恢复”。点开标签可以勾选或取消「额度恢复后自动继续」，选择只对这个会话有效，和聊天中额度提示卡片上的勾选框是同一个设置，任一处切换后另一处立即更新。自动继续关着而额度已恢复时，标签显示“额度 · 已恢复，未开自动继续”，这时开启自动继续，30 秒内会话继续。已排上继续任务时，新轮次期间保留标签。重置前再次遇到额度用尽时，继续沿用原倒计时。新轮次正常结束或取消，或者自动继续消息已发出时，标签消失。到时间时，如果会话最后一条消息已经不是额度用尽提示，插件不发送继续消息，标签也消失。安装 better-paseo 等改写助手消息的插件后，聊天中的卡片可能不显示，标签仍可用。

升级通知可以发给 webhook（默认），也可以发给幕僚长会话：在 `machine.json` 中把 `escalation.channel` 设为 `paseo-agent` 后，主会话的提问和错误按 `escalation.target` 中的工作区和会话标签匹配未归档会话，默认是“幕僚长”工作区中的 `role=coordinator`，并排队发送（多个时取创建时间最新的），不打断它正在进行的一轮。通知用一行说明事件、来源和下一步，保留原链接。请求编号等处理字段按 `键=值` 另行附上。新项目继续提示。新工作区默认不提示，包括同路径重复创建。MacBook 的事件经已登记主机通道发到 Mac mini 的幕僚长会话。幕僚长自己的事件不发给自己。这时“升级通知”编辑面板显示“通知对象：幕僚长会话”：当前找到的会话名和所在主机，找不到时写出查找条件；“发测试通知”发给当前幕僚长。多个候选时面板列出各会话编号，候选减少至一位后撤下告警。主会话收尾、换号和换号异常通知也走同一个通道（容量事件只记录不发送）。

升级通知连续 3 次投递失败时，控制台出现“升级通知异常”提示条。找不到幕僚长会话或发送失败时写出原因。webhook 通道鉴权被拒绝（HTTP 401 或 403）时提示在升级通知中更换鉴权信息，其他情况写出最近一次的状态码或网络错误。下一次投递成功、测试通知发送成功或在升级通知中更换 webhook 后，提示自动消失。关闭升级通知时提示也消失。会话归档或提问已不再等待后，这条升级事件不再重试投递。

子会话的普通命令失败只记录。涉及合并 master 或复盘的失败才转给主会话，附输出末尾，最多 512 字符。

打开事件转发后，Antigravity 子会话在本轮之外自己续跑（后台命令结束后继续工作，Paseo 显示为空闲且不发完成通知）时，静默 60 秒后告诉主会话“子会话后台续跑已结束”，附最后一条助手消息。不给子会话发续接。

### Claude 会员到期

在 Paseo 中打开「设置 → 主机 → 本机 → 插件 → 开发自动化」，这一页就是「Claude 会员到期」（插件只有这一个设置页，所以不显示页签）。选择本机 Claude 账号，填写每月续费日（1–31）和北京时间（HH:MM），然后点「保存」。列表显示由本插件提供额度卡片的账号，也包括已识别邮箱的独立用户账号。点「清除」可移除该账号的设置。「账号已不在本机」条目仅可清除。额度模块停用时，页面提示无法设置。

插件额度卡片在下一次刷新后显示「会员到期」和倒计时。剩余不足 3 天时显示警告色，不足 1 天时显示危险色。设置按主机保存。

### 复制自 Paseo 自带插件的文件

`server/vendor/paseo-0.19.0/claude-usage-source/` 原样复制 Paseo 0.19.0 自带插件 `claude-usage-source` 的 `server/usage.ts`、`server/stores.ts`、`server/rate-limit.ts`、`shared/input.ts` 和 `icon.svg`，保持相对路径，没有修改。Paseo 更新后运行 `npm run vendor:check` 比较，有变化时重新复制。自有逻辑放在 `server/modules/usage-claude-accounts/`。

### 迁入的旧插件

| 旧插件 | 迁入模块 | 来源版本 |
|---|---|---|
| `claude-quota-resume` | `usage.claudeAccounts` | 2026-11-07 的本机副本（OVERVIEW 更新于 11 月 7 日，要求 Paseo ≥ 0.14.0，已核对 0.15.0） |
| `subsession-quiet` | `answer.quietChildren` | 本机副本 0.0.0 |
| `event-notifications` | `answer.escalation`、`answer.quietChildren`（事件转发） | Mac Mini 副本，包含 2026-11-08 的启动重试修复 |

## Antigravity 多账号 Provider

`providers.antigravity` 模块在 Provider 实例（或兼容模式主实例）中按 `machine.json` 的 `antigravity.accounts` 列表注册 Antigravity Provider。模块默认关闭，保持原有 `antigravity-cy517`、`antigravity-beibeimao` 等 Provider ID 不变，已有会话可直接恢复；显示名称与启动命令从配置读取，源码不含邮箱或机器路径。

- 复制文件来源与版本：`server/modules/providers-antigravity/acp/{provider,tool-calls}.ts` 复制自 Paseo 0.19.0 内置 `antigravity-provider`（应用包 `builtin-plugins/antigravity-provider/`）的 ACP 实现，含 `runAcpProvider`、transformer、tool-calls 映射、acpOptions（`perModelThinkingOptions: true` 按每个模型分别读取真实思考等级、`deferTurnOnRunningTools`：`IsDaemon === true` 的工具与带 `CronExpression` 的 `schedule` 周期任务不保持本轮，其余后台命令运行时本轮不提前结束；`autoAcceptMode`、`waitForInitialCommands`、`loadReplayQuietPeriodMs`；等待后台工具时可 steer 插入新消息），过滤子会话转发的工具行并识别执行器失败，以及基于 `agy --version`（`>=1.5.1`）与 SSH 环境变量的可用性诊断。与源文件的差别只有：导入路径加 `.ts` 后缀、transformer 导出为 `antigravityTransformer` 供测试、`createAntigravityProvider` 改为 `createAntigravityAcpProvider` 并按账号参数化 id/label/description/command/icon；文件头注明来源，同步时以源文件为准重抄。配置驱动的工厂与 RPC 位于单独文件 `provider.ts` 和 `index.ts`。
- 命令与迁移：默认命令为 `agy-paseo acp --disable-telemetry`（包装脚本负责代理、钥匙串绕过和隔离用户，见提交 7aadd56；acp 参数与内置版一致）。Paseo 配置里的 `command` 以 replace 模式覆盖注册默认值，所以模块注册时发现旧 stream-json 形式（没有 `acp` 子命令）会自动补上 `acp --disable-telemetry` 写回 `config.json`（只写 `command` 键；备份、原子写入、读回核对，与 account.add 相同），随后通过共享守护进程连接调用 `reloadDaemonConfig` 让守护进程热重载 `agents.providers`（守护进程不监听文件变化，不重载的话内存里仍是旧命令）。包装脚本对未知参数透传给 `agy`，代理与钥匙串绕过等环境保持不变。迁移结果只写插件日志，不进页面错误提示。
- 读取和写入的本机文件与环境变量（不复制凭据）：
  - `PASEO_GHSUB_MACHINE_CONFIG` 或 `~/.paseo/github-subscriptions/machine.json`：读取 `modules["providers.antigravity"]` 与 `antigravity.accounts`。
  - `PASEO_HOME`（默认 `~/.paseo`）下的 `~/.paseo/config.json`：同步读取 `plugins["<providerId>-provider"]`（若旧插件仍启用，或 config.json 读不出、无法解析，都按“仍启用”处理：跳过该账号并报错）及 `agents.providers[providerId]`（新增账号时写入 `enabled`、`label`、`command`、`env.HOME`、`env.HTTPS_PROXY`、`env.HTTP_PROXY`）。
  - 各账号的 Antigravity CLI 在其配置的 `HOME` 目录下自行读取登录凭据。
- `machine.json` 的账号 ID 必须匹配 `antigravity-[a-z0-9][a-z0-9-]{0,31}`，因此不会占用内置 `antigravity`、`cloud-session` 等 Provider ID。`homeDir` 只在新增账号时写入 Paseo 配置的 `env.HOME`；之后页面显示 Paseo 配置里的值，启动不读 `machine.json` 的 `homeDir`、`proxy`。
- 新增账号（`antigravity.account.add`）：`command`、`env`、`label` 不在 `paseo.config.patch` 支持范围内，所以直接写 `~/.paseo/config.json`——先备份（`config.json.bak-<毫秒时间>`）、原子写入、读回核对，再写 `machine.json`（同样先备份）；`machine.json` 写失败时用备份恢复 `config.json`。任一文件存在但无法解析时报错，不写入。新账号需要重载 Provider 实例才生效。
- 启停账号（`antigravity.account.toggle`）：写 `machine.json`（先备份），再向守护进程发 `paseo.config.patch` `{ providers: { <id>: { enabled } } }` 并检查返回；失败时恢复 `machine.json` 并报错。
- “需要重载”不存在内存标志里，而由“启动时实际注册的账号”和“配置里启用的账号”比较得出；Provider 实例重载后自动清除。

## 其他 Provider 额度来源

`usage.providerQuotas` 模块在主实例中按 `machine.json` 的 `providerQuotas` 配置逐个启用额度来源，并支持配置隐藏 Paseo 内置额度来源（`hideBuiltin`：可选 `codex`、`cursor`、`grok`、`kimi`、`zai`）。模块默认关闭。注册前同步读取 `~/.paseo/config.json` 的 `plugins`：若 `provider-quotas-usage-source` 仍启用则跳过对应来源并报错；若 Mac mini 上的 `glm-usage-source` 仍启用则跳过 `glm` 来源并报错，确保 `glm` 在两边只注册一次。

- 复制文件来源与版本：`server/modules/usage-provider-quotas/server/{usage,usage-display,token-switch,token-hub-quota,token-hub-browser}.ts` 与 `icons/{antigravity,codex,cursor,grok,qoder,zai}.svg` 复制自本机插件 `provider-quotas-usage-source` v0.1.0，之后做过以下修改（不再是原样复制）：删除了内置的 Antigravity OAuth 客户端密钥，改为读环境变量或 `agy-oauth.json`；网络与代理代码移到 `net.ts`；凭据写回改为原子写入；Codex 不再刷新令牌；子进程统一跟踪并在模块停止时结束。模块开关、旧插件冲突保护、内置来源隐藏及 RPC 位于单独文件 `index.ts` 和 `hide-builtin.ts`。
- **`hideBuiltin` 目前只保存配置，还没有生效**：过滤内置额度来源的显示需要在客户端实现，尚未做；快照的 `hideBuiltinApplied` 为 `false`。
- 各额度来源读取的本机文件与环境变量（不复制凭据）。插件不再实现 Cursor、Grok 额度，这两张卡用官方内置来源。Codex 令牌过期时只提示，插件不刷新、不写回（刷新会让 Codex CLI 登出）：
  - 公共配置与代理：读取环境变量 `PASEO_HOME`（默认 `~/.paseo`）、`~/.paseo/config.json` 的 `plugins` 与 `agents.providers`；网络请求读取 Provider `env.HTTPS_PROXY` / `env.HTTP_PROXY`、进程环境变量 `HTTPS_PROXY` / `https_proxy` / `HTTP_PROXY` / `http_proxy`，以及 macOS 系统代理（`scutil --proxy`，先读 HTTPS 再读 HTTP，遵守例外列表；调用带 2 秒超时，结果缓存 60 秒）。账号显式配置的代理连接失败时报错，不改直连；带刷新令牌的请求即使走系统代理，失败也不直连。
  - `antigravity-multi`（Antigravity 多账号额度）：保留独立来源 ID，避免与 Paseo 内置来源重名导致插件加载失败；`machine.json` 里的旧写法 `antigravity` 按新 ID 处理。覆盖已启用的 Antigravity Provider，包括默认 `antigravity` 及各隔离账号。Paseo 0.19.0 的内置额度源只在显式刷新时查询默认账号。额度工具和新建会话检查优先使用已启用的多账号来源匹配该账号。多账号来源按 Provider 配置的 `env.HOME`（默认系统主目录 `~`）检查 `<HOME>/.gemini/antigravity-cli` 目录并调用该账号配置的 `agy` / `agy-paseo` 命令执行 `-p /usage --output-format json`（默认账号走登录钥匙串，隔离账号自动保障 `SSH_CONNECTION` 避开钥匙串；未显式配置代理时复用 macOS 系统代理）。
  - `codex-multi`（Codex 多账号额度）：读取会话或 Provider `env.CODEX_HOME`（默认 `~/.codex`）下的 `<CODEX_HOME>/auth.json`。
  - `glm`（GLM Coding Plan 额度）：读取会话或 Provider `env.XDG_CONFIG_HOME`、进程环境变量 `XDG_CONFIG_HOME`（默认 `~/.config`）下的 `<XDG_CONFIG_HOME>/glm-acp-agent/credentials.json` 中的 `z_ai_api_key`。
  - `qoder`（Qoder 额度）：调用 Provider `command[0]` 或 `~/.local/bin/qodercli`（以 `--sdk` 协议运行，传入 Provider `env.HOME` 或系统主目录）。
  - `opencode-token-switch`（OpenCode TokenHub 额度）：只读打开 `<HOME>/.token-switch/token-switch.db`（SQLite）、读取 `env.OPENCODE_CONFIG` 或 `<XDG_CONFIG_HOME|~/.config>/opencode/opencode.json`、读取 `~/.paseo/token-hub-browser.json` 并通过 `~/.local/bin/ego-browser` 查询同账号共享额度，脱敏后的观测时间缓存在 `~/.paseo/cache/provider-quotas-usage-source/`。
  - `magpie`（Magpie 代理池额度）：从 `~/.paseo/config.json` 发现未停用且指向本机回环 Magpie 地址的 Provider（按环境变量或 Claude/Codex/Pi 配置解析），直连只读请求本机 `/v1/magpie/quotas` 汇总池子总余额与各上游 Key 余额（不读取密钥文件）。

## 新建会话额度拦截与跨主机查询

「开发自动化 → Provider 与账号」中的「新建会话额度检查」卡片按本机 Provider 清单逐个调整拦截：选择一个 Provider 后「停止拦截」或「恢复拦截」，保存写回本机 `machine.json` 的 `quotaGate.excludeProviders` 并立即生效，不需要重载插件。恢复被 `codex*` 之类通配模式放行的 Provider 时，通配按本机现有 Provider 展开成精确项，只影响这台机器。卡片右上开关整体启停模块（需重载插件）；阈值 `minRemainingPct` 与手写配置见插件 README。守护进程暂不可用时 Provider 清单读取失败，按钮停用并自动重试。

会话同时内置只读 MCP 工具 `provider_quotas`（由 `providers.quotaTool` 模块提供，默认启用）。调用方无需指定主机即可一次查询本机及所有已配对在线主机的 Provider 额度与并发会话负载：结果按真实底层账号跨主机去重（不输出邮箱与凭据），共享窗口低于 1% 判为不可用（1% 及以上仍可用），默认隐藏不可用账号与不可用主机（传 `includeUnavailable: true` 可查看全部）；输出为高压缩 Markdown 表格（顶部一行列出 `H1`/`H2` 对应的 `serverId` 与主机状态，表格按推荐度列出可用账号及 `H#/providerId`），离线或查询失败的主机在主机行显式给出原因。

## 主会话收尾与容量

容量查询会列出本机账号的派发余量和排序理由，估算时合计同账号的主会话、正在运行的子会话与总协调。空闲的非主会话仍显示在快照里，预计消耗为 0。默认提供新旧结果对照，待双机自检通过后可切换到按阶段估算。周额度紧张时会标出仅适合轻负载的账号。

可选模块自动整理带需求单号的主会话，并按 Claude 实时额度计算可承接数。额度用尽时，符合条件的主会话优先在已核实的 Claude 账号之间原地切换。待答时切换排队，答复后才生效。通知区分排队、切换完成和新建会话接任。点名账号的会话保留原账号并报告异常。收尾、容量和迁移事件跟随升级通知的投递通道，发给幕僚长会话或总控 webhook。发给幕僚长会话时，容量事件只记录不发送，幕僚长需要时实时查询容量。收尾通知或容量和换号通知连续 3 次投递失败时，控制台每个页面顶部出现红色提示条，写出哪类通知、失败次数和最近一次的原因（找不到幕僚长会话、发送失败、读不到 Webhook 凭据、鉴权被拒绝、状态码或网络错误）；点「查看」打开升级通知面板检查通道和凭据。下一次送达后提示消失。关闭对应模块后不再显示。模块默认关闭，迁移默认关闭；配置和联调步骤见 `docs/answer-usage-modules.md`。

## 完成通知空转

同一对本机会话在五分钟内被对方的完成通知连续唤醒四个来回，双方只回复空文本、没有新进展或重复的短句时，控制台显示空转告警。幕僚长收到一条含会话编号、轮数、持续时间和处理建议的通知。幕僚长参与空转、查不到或会话通道不可用时，改用升级通知 Webhook 向用户发送同一行。Webhook 也无法送达时，控制台显示投递状态。 Paseo 0.18.2 的归档会话若确实被内置完成订阅唤醒，现任幕僚长会收到告警。每次归档只通知一次。

Paseo 0.19.0 在仍可撤回的队列中识别到空转通知时，尝试撤回低优先方向的一条通知。正常委派的父会话仍能收到子会话完成回执。Paseo 0.18.2 由幕僚长和用户人工处理。模块默认启用，可在本机模块设置关闭。 [判定与验证](docs/finish-loop.md)

## 宿主 Paseo 兼容性告警

守护进程版本与插件构建 SDK 不一致，或日志出现协议校验失败时，幕僚长收到一行升级通知。通知写明主机、版本和要检查的功能。同一次版本观察只提醒一次。

## 主机磁盘告警

主实例每 10 分钟读本机各挂载点（默认 `/`）的剩余空间，可选读剩余内存。低于设定值时，先把告警发给本机正在运行的总协调会话（标题以「【DSH issue 整理与派发】」开头，或带 `role=chief-of-staff` 标签），消息加入它正在进行的一轮，不打断。没有总协调会话时，按 `machine.json` 的 `hostDisk.cleanup`（`provider`、`model`、`cwd`，可选 `modeId`、`workspaceId`）新建一个带 `role=disk-cleanup` 标签的清理会话；已有未结束的清理会话时不再新建；没有配置 `cleanup` 时只写日志。不提醒在办需求的主会话。同一主机仍不足时按 `hostDisk.repeatMinutes`（默认 120）重复，恢复后重新计时。阈值用 `hostDisk.minFreeDiskGiB`（默认 20）与 `hostDisk.minFreeMemoryGiB`（默认不检查），挂载点用 `hostDisk.paths`；在 `modules` 中设置 `"ops.hostDisk": false` 关闭。来源：deepseek-harness#2515 复盘，MacBook 磁盘写满让在办需求停工约 9 小时。

## 代理定时心跳

`heartbeats` 模块为每个 Paseo 代理提供定时心跳管理，读取本机 `~/.paseo/schedules` 下的代理计划并通过 Paseo CLI 创建、修改和删除心跳：

- **心跳气泡**：仅当代理已有生效或暂停中的心跳（数量 ≥ 1）时，在输入框旁显示心跳数量气泡，点击气泡直接打开该代理的心跳面板；数量为 0 时不显示气泡。
- **命令面板与心跳面板**：在代理视图打开命令面板（`⌘K`）选择「打开心跳面板」，或通过代理右侧面板栏的「心跳」入口进入，即可查看、新建、修改和删除当前代理的心跳（支持延迟单次运行、中英文周期短语及五段式 Cron 表达式）。

## 侧栏工作区状态徽标

`workspace.status` 模块默认启用，通过只读 RPC `workspace-status.snapshot` 汇总本机与已配对在线主机各工作区的活跃心跳、后台任务、GitHub 订阅以及跨主机运行中子孙会话，并向 Paseo 原生侧栏的「显示」菜单注册四项「图标 + 数字」工作区行徽标（不带中文文字，节省行宽）：

- **运行中子会话**：统计工作区内会话在同工作区、跨工作区及已配对远端主机上的运行中子孙会话，数量 ≥ 1 时以蓝色 `Bot` 图标加数字显示。
- **心跳**：统计指向工作区内会话的活跃心跳，数量 ≥ 1 时以 `HeartPulse` 图标加数字显示。
- **后台任务**：统计工作区内会话的后台任务，有运行中任务时以蓝色 `Layers` 图标加运行数显示，仅挂起时以灰色 `Layers` 图标加总数显示。
- **GitHub 订阅**：统计工作区内会话的有效 GitHub 订阅，数量 ≥ 1 时以 GitHub 图标加数字显示。

在 `machine.json` 的 `modules` 中设置 `"workspace.status": false` 可关闭。

## 主会话任务概览

主会话工作区的右侧栏有「任务概览」标签。它显示一个需求的阶段、工单拓扑、每个工单的状态和负责的子会话，替代 DSH 的「开发进展看板」。数据由插件从 Paseo 和 GitHub 采集，再加上主会话用工具登记的拓扑和状态，不需要跟踪子代理。详细规则见 [任务概览模块规则](docs/task-overview.md)。

每小时检查工作区标题含「主会话」或已派发子会话的会话。缺少 `role=main`、`need=<需求单号>` 或本会话的登记时，插件给该会话排队发一行提醒。同一会话跨重载只提醒一次。

### 入口

- **标题栏按钮「任务概览」**：只在主会话工作区（本主机上有带 `role=main` 标签会话的工作区）显示。有卡点时按钮写「任务概览 · <数量>」，数量是「需要你」和「在等你」的总数。点按钮在右侧栏打开「任务概览」。
- **Command Center**：在工作区中选「打开任务概览」。
- **首次自动选中**：桌面版中，主会话工作区第一次显示、而且主会话已登记任务时，插件自动打开一次右侧栏并选中「任务概览」。规则如下：
  - 每台设备、每个工作区只自动做一次。主会话接班到新工作区后，新工作区会再自动做一次。
  - 之后你改选「文件」或「变更」，插件不会改回来。
  - 用 Paseo 自带按钮收起再打开右侧栏，仍显示你上次选的标签。
  - 手机上不自动做。
  - 窄窗口中按钮被收进“更多”菜单时，这次不会自动做。

### 区块

内容自上而下：

1. **需求头部**：需求名称和说明、需求单和交付记录链接、实现进度环（子会话待办的完成比例）、完成工单数、采集时间和每台主机的采集状态。另一台主机读不到时写「部分数据」。
2. **阶段条**：ODD 的 10 个主流程阶段，加「暂停」。阶段从主会话工作区名 `<单号>【<阶段>】<需求名>` 解析；工作区名不是这个格式时显示“未知”。阶段上的 ↺ 数字是退回次数。
3. **状态计数**：各状态的工单数。
4. **卡点**：「需要你」「在等你」「兜圈子」「疑似兜圈子」逐条列出。
5. **拓扑图或列表**：
   - 拓扑图：有依赖的工单按依赖分层画，实线箭头是依赖。等待用虚线，被 2 个以上任务等待的工单金色描边。没有依赖的工单排在下方网格中，卡点在前，完成在后。
   - 列表：按依赖层次分批列出。
   - 手机、右侧栏宽度小于 360 或工单 30 个以上时，默认用列表，可以切换。
6. **任务详情**：点工单后显示说明、依赖、被等待、证据句（标明「插件推导」或「主会话登记」）、合并请求状态和检查结论、交接、验收录屏轮次和负责的子会话卡片。
7. **未关联任务的子会话**：带本需求 `need` 标签、但没有关联工单的子会话。按「请主会话补关联」会给主会话发一条消息，由主会话用工具登记。按钮本身不改数据。
8. **最近事件**：插件比较前后两次结果自动记录，默认收起。
9. **图例**。

### 子会话卡片

每张卡片显示以下内容：

- 会话名、角色、模型、所在主机、状态和最后活动时间。
- **现在在做**：Provider 没有进行中状态时（例如 Antigravity），或取自最后回复时，标「推测」。
- **待办清单和完成数**：云端会话等没有待办的会话显示“这个会话没有待办清单”。
- **上下文占用条**：金线是 smart zone 阈值。接近阈值时提示在阶段边界交接。上下文未知时写出原因：Provider 不报告用量，或还没有用量数据（例如守护进程重启后本轮还没结束）。本轮运行超过 45 分钟且上下文仍未知时，提示主会话人工检查一次。
- **待审批权限**：显示「去审批」按钮。
- **疑似兜圈子或兜圈子**。
- 「打开会话」按钮。会话在另一台主机、而客户端不能切换主机时，卡片提示切到该主机后再打开。

被接替和已归档的会话画成淡色，并写接替者。

### 状态和说明行

工单状态有：未开始、进行中、验证中、评审中、等待、被阻塞、完成。等待时，状态牌写等待的种类：等主会话、在等你、等合并、等依赖、等评审、等接手。

说明行写法：

| 说明行 | 含义 |
|---|---|
| 「需要你：…」 | 需要你做的事：主会话登记的被阻塞，或子会话的权限请求 |
| 「在等你：…」 | 等你回答或确认 |
| 「等 <任务名>：…」 | 等其他任务 |
| 「等依赖：…」 | 上游还没完成，不算卡点 |
| 「等主会话：子会话已结束本轮」 | 子会话都已空闲，等主会话安排下一步 |
| 「疑似兜圈子：…」 | 同一工具连续失败且错误相同，或短时间内多次压缩上下文。工单在等你回答时，说明行仍写「在等你」，兜圈子只作次要标记 |
| 「兜圈子：…」 | 主会话巡检后确认 |

运行中的工单，说明行显示子会话“现在在做”的内容。

### 「需要你」进入人工待办

主会话登记的「需要你」卡点会出现在人工待办中，标「需要你」，并用现有语音提醒播报一次。

- 播报规则同提问：只在在线模式、未暂停、冷却结束时播报。
- 播报失败后进入冷却。
- 不知道是否播出时，不再重播，这条只留在人工待办中。
- 卡点解除，或需求被删除、需求文件损坏时，这条待办自动移出。
- 权限请求和提问本来就在人工待办中，不重复出现。

### 告警

以下情况，插件给主会话发一条以「【任务概览告警】」开头的消息：

- 子会话上下文达到模型窗口的 80%，提示在工单或阶段边界交接；用量达到 500K 时提示不再派新工单。窗口上限未知或用量按输入 token 估算时，500K 同时是交接门槛。
- 上下文未知、且本轮已运行超过 45 分钟。消息写明原因。
- 子会话卡住：在运行，但 15 分钟没有活动。只有后台任务（例如等 CI）在跑的会话不算卡住。

同一会话的同一上下文门槛只提醒一次。会话归档或关闭后，插件停止生成它的上下文告警，撤回仍在主会话队列中的对应消息。卡住告警在恢复后再发生时可以再次发送。发送超时时记为已尝试，不重发。

### 需求收尾

主会话工作区名的阶段变为「已完成」时，插件记下收尾时间。收尾 14 天后，插件删除这个需求的任务概览数据。阶段从「已完成」改回其他阶段时，收尾时间清除。

### 主会话的三个工具

带 `role=main` 和 `need=<需求单号>` 标签的主会话有三个工具，只能写自己的需求：

| 工具 | 用途 |
|---|---|
| `task_overview_register` | 登记需求名称、工单、依赖和关联会话。工单分发后调用一次，拓扑变化时再调用 |
| `task_overview_update` | 登记插件推不出的变化：被阻塞、等待、完成、补关联、合并请求链接、交接和接替、验收录屏轮次、按仓库的细分阶段、阶段退回、确认或解除兜圈子 |
| `task_overview_get` | 读回概览；可附带子会话、上下文数字和事件，用于派发简报和复盘 |

登记的链接只接受 `https://` 开头的地址。主会话打开后才补标签时，要重载插件或重开会话才有这三个工具。总协调会话没有写工具。只靠置顶判定、没有 `role=main` 标签的主会话没有标题栏按钮，也不会自动选中，可以用 Command Center 打开。

### 开源来源与许可声明

代理心跳功能参考并改编自 `panrafal/paseo-plugins` 仓库（提交 `004c6a80c6aa8e76bb563694c3eee5c2c0b0466f`）中的 `agent-heartbeats` 目录，按 MIT 许可证使用并针对 Paseo 0.15 / 0.16 插件接口与中文界面做了适配：

```text
MIT License

Copyright (c) 2026 panrafal

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is furnished
to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Claude 额度查询正常复用五分钟缓存，Provider 名称仍每分钟更新。登录续期不再强制刷新全部账号；会话刚触及额度上限而缓存尚未更新时，后台每五分钟补查，最多六小时，开始新轮次或归档会取消补查。普通账号在本插件内合并并发请求，429 按服务器 Retry-After 等待；响应缺少有效等待时间时等待十五分钟。等待记录只保存账号哈希和截止时间，插件重载或令牌续期不会清除已确认账号的等待。独立 macOS 用户查询程序暂不提供 Retry-After，连续 429 采用十五、三十、六十分钟等待，并跨重载保留。Paseo 自带额度来源仍使用自己的缓存，本插件不能统一其他进程的查询。
