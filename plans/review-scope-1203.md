# 开发自动化插件｜12 月 3 日需求范围核查

本轮请确认做哪些改动。建议修复子会话误转发和订阅推送误打断，推进账号容量评估，并将同机账号比较并入容量评估。Antigravity 先核查可行的插话场景，再决定投入。隔离用户问题先完成不同系统用户验收。已实施改进汇总已关单。

核查基线为仓库 main `c03fd11`。Mac mini 和 MacBook 均运行 Paseo 0.18.2，插件均为兼容角色，安装提交为 `8a218a3`（PR #141）。两机的 GitHub 订阅、子会话免提醒和定时任务工作区模块运行中。Mac mini 容量模块运行中，MacBook 容量模块关闭。两机安装提交都包含原订阅排队修复，均尚未包含子会话转发修复。以下分别注明历史证据、现有行为和未覆盖项。 [main 核查提交](https://github.com/fliggy-travel-ai/paseo-develop-plugin/commit/c03fd11) · [双机安装提交](https://github.com/fliggy-travel-ai/paseo-develop-plugin/commit/8a218a3b0945fc971191fd4d0a73573928b76f40)

## 子会话事件误转发（#140）

**当时属实。** 12-02 06:52 UTC 和 07:03 UTC，MacBook 审计均记录了向另一主机发出并送达的 shell 失败事件。第一条命令输出含「复盘」字样，命令本身未命中，输出 60,938 字符。第二条命中批量提交说明中的 heredoc 正文，输出 7,903 字符。两条都走了正常的跨主机路由。 [子会话事件工单](https://github.com/fliggy-travel-ai/paseo-develop-plugin/issues/140#issuecomment-7369594381)

**现在仍存在。** main 和双机安装版本仍按整份通知匹配关键词，再把完整通知序列化。PR #144 已覆盖两种误报、同一规则下的合法转发和旧队列，修改为最多保留输出末尾 512 字符。当前提交定向 25 项与两项 CI 任务通过，前一提交隔离守护进程联调 23 项通过。PR 保持打开，等用户确认范围。 [整份通知关键词判断，protocol.ts:35](https://github.com/fliggy-travel-ai/paseo-develop-plugin/blob/c03fd11/paseo-github-subscriptions/server/notify/protocol.ts#L35) · [同机与跨机发送入口，forward.ts:106](https://github.com/fliggy-travel-ai/paseo-develop-plugin/blob/c03fd11/paseo-github-subscriptions/server/modules/answer-quiet-children/forward.ts#L106) · [修复 PR](https://github.com/fliggy-travel-ai/paseo-develop-plugin/pull/144)

**建议做，小。** 合并已审代码后，择空档发布并用双机验收会话对照一条普通失败、一条需主会话处理的失败和输出长度。

## 账号容量评估（#143）

**耗尽与换号属实。** Mac mini 换号日志按 12-02～12-03 UTC 日期统计有 68 条结果，10 条迁移完成，58 条没有目标。日志只保留触发和换号结果。三个案例的耗尽前余额、阶段和并发没有一并记录，不能据此证明提前多久会判断可接或不可接。 [容量工单及实测方案](https://github.com/fliggy-travel-ai/paseo-develop-plugin/issues/143)

**现在仍存在。** main 和安装版本以套餐固定容量和五小时消耗比例推算，负载只计置顶工作区内的未关闭会话，也未按角色或阶段区分。现场 Mac mini 旧快照返回 7 个账号、可加 9 个会话，5 个账号挂有会话。MacBook 此模块关闭，验收时用隔离环境读回。 [固定档位和速度判断，model.ts:25](https://github.com/fliggy-travel-ai/paseo-develop-plugin/blob/c03fd11/paseo-github-subscriptions/server/modules/capacity/model.ts#L25) · [会话计数入口，index.ts:42](https://github.com/fliggy-travel-ai/paseo-develop-plugin/blob/c03fd11/paseo-github-subscriptions/server/modules/capacity/index.ts#L42)

**建议做，大。** 复用双窗口额度和会话阶段，合计同账号主会话、子会话和总协调负载，统一派发和换号排序。修订方案按 Max 5x 与 Pro 比例设先验，周约束计入新会话预计存续期，给出五账号验算。用影子结果补历史数据缺口和误判统计。 [修订容量方案](143-capacity-by-stage.md) · [DSH 消费方通知](https://github.com/fliggy-travel-ai/deepseek-harness/issues/2751)

## Antigravity 运行中插话（#125）

**当时属实。** 11-22 评测与环境会话均报告没有及时收到中途要求，并在后续回复中确认收到后的动作。复盘估计两处合计等待约 55 分钟。 [原事件和会话证据](https://github.com/fliggy-travel-ai/paseo-develop-plugin/issues/125)

**当前部分可行。** main 和双机安装所用适配器启用了后台工具延长当前轮次。Paseo 0.18.2 的 ACP 实现会在原生请求已返回、Paseo 仍等待后台工具的阶段接受插话。原生请求仍执行时，SDK 不提供在前台命令结束处安全插入的通路。SDK 报接受时，后续提示尚未确认由 Antigravity 处理。MacBook 实际读过一个运行中会话的能力，无主动插话，未验证这一轮的实际送达。 [后台轮次配置，provider.ts:203](https://github.com/fliggy-travel-ai/paseo-develop-plugin/blob/c03fd11/paseo-github-subscriptions/server/modules/providers-antigravity/acp/provider.ts#L203) · [安装包契约核查](https://github.com/fliggy-travel-ai/paseo-develop-plugin/issues/125)

**建议做，可行性验收小，完整改造大。** 先用专用会话各验证一个前台和后台工具，读回同一轮、工具正常退出和模型实际收到的证据。前台的完整能力依赖上游提供安全投递边界。

## 派发前比较同主机账号（#126）

**当时属实。** 原派发只留了所选账号五小时约四分之一的余量，缺其他账号对照，事后无法核对选择。后续复盘还记录了远端额度缺失、同账号重复派发。 [复盘迁移与历史记录](https://github.com/fliggy-travel-ai/paseo-develop-plugin/issues/126)

**当前部分已做。** main 与双机安装已有 Provider 额度查询，能列各主机的可用账号、两窗口、运行会话数和跨主机账号去重。当前查询没有占用阶段、启动消耗、重置前承载或与换号统一的排序，也不能代替 DSH 派发记录。 [工具和主机采集入口，index.ts:51](https://github.com/fliggy-travel-ai/paseo-develop-plugin/blob/c03fd11/paseo-github-subscriptions/server/modules/providers-quota-tool/index.ts#L51) · [现有额度排序，provider-quota-tool.ts:549](https://github.com/fliggy-travel-ai/paseo-develop-plugin/blob/c03fd11/paseo-github-subscriptions/shared/provider-quota-tool.ts#L549)

**建议并入账号容量评估（#143）。** 保留现有额度查询，补同主机比较表、排名理由和未覆盖账号，供派发方记录。

## 隔离系统用户的定时检查与消息（#127）

**当时属实。** 11-30 主会话创建定时检查时，CLI 报创建另一系统用户的 Paseo schedules 目录被拒。原记录没有同一环境下发消息失败的回执。 [复盘原记录](https://github.com/fliggy-travel-ai/paseo-develop-plugin/issues/127)

**当前有守护进程代写路径，真实不同系统用户未验证。** Paseo 0.18.2 的 CLI 把创建计划交给 `scheduleCreate`，存储服务归守护进程。插件当前模块负责已有计划工作区的命名和置顶。两机版本相同。MacBook 用真实 Paseo 0.18.2 CLI 和临时守护进程做权限隔离实测。CLI 不能写守护进程目录，自己的 Paseo 目录可写。定时计划在守护进程目录落盘并读回，会话时间线收到验收消息一次，CLI 客户端标识只写调用方自己的目录。反向对照发现，调用方自己的目录也不可写时，CLI 会在创建客户端标识时被拒。两机切换真实系统用户均需要系统认证，因此这次实测覆盖了文件权限与连接行为，未覆盖实际隔离账号的登录和凭据配置。 [计划工作区插件逻辑，index.ts:19](https://github.com/fliggy-travel-ai/paseo-develop-plugin/blob/c03fd11/paseo-github-subscriptions/server/modules/schedule-workspaces/index.ts#L19)

**建议保留补验，小。** 用实际的隔离账号明确指定目标守护进程，创建不触发的短期计划并给验收会话发送消息。确认两项通过即可关单。复现拒绝时先定位 CLI 选择的状态目录或连接入口。

## 订阅推送等工具结束（#128）

**当时属实。** 原复盘记录过 Git 锁残留、会话重复建立和提交中断。PR #84 于 11-29 11:56 UTC 合并，实现了工具调用运行中排队、调用结束后按原编号顺序发送。main 和两机安装提交均包含该 PR。 [原 20 条时间线保护及联调记录](https://github.com/fliggy-travel-ai/paseo-develop-plugin/pull/84)

**当前保护局部有效。** 当前代码只查 20 条时间线，且读取失败时放行。复现显示同一轮的运行工具被 21 条后续记录挤出时，完整轮次判定为运行中，末尾 20 条判定为无运行工具。检查后到发信前也仍可能开始新工具。 [工具检查，delivery.ts:116](https://github.com/fliggy-travel-ai/paseo-develop-plugin/blob/c03fd11/paseo-github-subscriptions/server/delivery.ts#L116) · [读失败继续发，delivery.ts:221](https://github.com/fliggy-travel-ai/paseo-develop-plugin/blob/c03fd11/paseo-github-subscriptions/server/delivery.ts#L221)

**建议并入订阅推送不打断长短命令（#129）。** 保留原 PR 作为已实施历史，两个工单共用剩余修复和验收。

## 订阅推送不打断长短命令（#129）

**后续短命令中断属实。** 11-29 10:10 复盘记录了一次正在发送 GitHub 评论的命令被订阅推送打断，约 40 分钟后才确认评论未发出。该记录没有时区或当时安装提交。若按 UTC 或北京时间，事件都早于 PR #84 合并。现有证据不足以把当时的中断归因到 PR #84 部署后退化，或确定命中了哪一条漏拦分支。 [承接工单与原复盘](https://github.com/fliggy-travel-ai/paseo-develop-plugin/issues/129) · [原修复合并记录](https://github.com/fliggy-travel-ai/paseo-develop-plugin/pull/84)

**现在仍可能发生。** 除了工具检查范围和时间差，Paseo 的 `steer` 在不支持原生插话时可以更换当前轮次。插件目前的队列分支也省略了显式行为字段，而无发信会话的默认行为不是安全队列。双机 0.18.2 已公告支持无发信会话的显式排队。未给生产会话注入消息复现。 [检查时点和发送选项，delivery.ts:182](https://github.com/fliggy-travel-ai/paseo-develop-plugin/blob/c03fd11/paseo-github-subscriptions/server/delivery.ts#L182) · [当前核查结论](https://github.com/fliggy-travel-ai/paseo-develop-plugin/issues/129#issuecomment-7369654208)

**建议做，中。** 检查当前完整轮次并在状态不明时保持排队，用守护进程显式队列消除最后的竞态。工具结束且会话空闲时立即送达，轮次仍忙时在安全边界补送。验收短命令、长命令、读失败、临界竞态和同一消息只出现一次。

## 已实施改进汇总（#130）

**已逐条核验并关单。** 主线可找到八项实施证据，包括额度恢复前复查、构建依赖检查、续期测试预算、开发检查要求、主机资源告警以及提问期间的订阅排队。MacBook 定向测试 50 项中 46 项通过，四个独立用户续期夹具失败已另开缺陷单，当前未发现与 Paseo CLI 跨用户问题同因。 [八项核验与关单](https://github.com/fliggy-travel-ai/paseo-develop-plugin/issues/130#issuecomment-7369599321) · [续期夹具缺陷](https://github.com/fliggy-travel-ai/paseo-develop-plugin/issues/145)
