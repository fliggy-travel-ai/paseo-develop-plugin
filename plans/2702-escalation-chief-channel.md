# 2702 升级通知改发幕僚长会话：方案

> 容量事件的投递方式已由 [2702-escalation-chief-capacity.md](2702-escalation-chief-capacity.md) 修改：幕僚长通道下容量事件只记录，不发送。

需求：fliggy-travel-ai/deepseek-harness#2702。预选方案见需求单评论 7333594083（主会话按用户偏好预选）。本文记录可行性核实结论和落地细节。

## 可行性核实

| 问题 | 结论 | 依据 |
|---|---|---|
| 插件能否读工作区标签 | 能。工作区列表每项带 `labels: string[]`（标签名）。升级通知运行时已订阅工作区列表，维护的 `workspaces` 表中有 `labels`。 | `@getpaseo/client` 的工作区类型；`dispatch-finalize` 用 `setWorkspaceLabel` 写“主会话”标签，读回同一字段。 |
| 能否发给另一台主机上的指定会话 | 能。`connectRegisteredHost(client, serverId)` 经已登记主机通道连到对方守护进程，`createPaseoApi(peer)` 可列出对方的工作区和会话并发送消息。 | `server/notify/peer.ts`；子会话事件转发（`answer-quiet-children/forward.ts`）已在用。 |
| 发消息能否排队、不打断 | 能。`agents.ref(id).send(text, { activeTurnBehavior: 'queue', messageId })`：目标正在运行时等这一轮结束再送达，空闲时立即开始一轮。 | `@getpaseo/client` 的 `SendMessageOptions`。 |

结论：预选方案可以做到，不需要修改其中任何一条。补充一个细节：MacBook 要知道目标在哪台主机，所以 `escalation.target.serverId` 写目标主机的 serverId（只在 MacBook 上填，主机之间不同，放在 `machine.json`）。

## 配置（`machine.json` 的 `escalation` 区块）

```json
"channel": "paseo-agent",
"target": { "workspaceLabel": "幕僚长", "agentLabels": { "role": "coordinator" }, "serverId": "<目标主机 serverId，只在另一台主机上写>" }
```

- `channel`：`webhook`（默认，等于改动前行为）或 `paseo-agent`。
- `target` 全部可省略，默认值见上（`serverId` 默认不写，表示本机）。

## 行为

1. **找目标**：在目标主机上列出带 `workspaceLabel` 标签、未归档的工作区，取其中未归档、标签包含 `agentLabels` 全部键值的会话；有多个时取 `updatedAt` 最新的一个。每次投递时现查，幕僚长接班换会话后自动跟上。
2. **发送**：`activeTurnBehavior: 'queue'`，`messageId` 为通知编号。消息第一行是中文摘要（事件类型、来源会话名、需求号、问题正文），后面是与 webhook 相同的结构化负载（`webhookPayload`）。合并窗口、时段规则、预筛、去重不变。
3. **不发给自己**：来源会话就是目标幕僚长会话时只记录；合并通知中去掉幕僚长自己的成员，全部去掉后只记录。非主会话的事件沿用现有规则只记录。
4. **失败**：
   - 找不到目标、连不上目标主机：已知没有发送，引擎按原规则退避重试，计一次投递失败。
   - `send` 本身报错：结果未知（可能已经送达）。不自动重发，事件移出队列，审计记 `delivery-unknown`，页面记录为失败，计一次投递失败。
   - 连续失败告警复用现有计数，文案通用化：“升级通知已连续 N 次投递失败（最近一次：找不到幕僚长会话）”“……（最近一次：发给幕僚长会话失败）”。webhook 通道的文案不变。
5. **跨主机**：MacBook 的升级通知在 MacBook 上判定主会话、合并、按时段规则排队，投递时经已登记主机通道发给 Mac mini 上的幕僚长会话。负载中的 `serverId` 标明来源主机。

## 补充范围：收尾、容量、换号通知

主会话审查方案时发现：`dispatch-finalize/notifier.ts` 的 `createNotifier` 也直接用 `escalation.webhook` 发送 `main_finalized`、`capacity`、`main_migrated`、`main_migration_planned`、`lb_exception`。它不受升级通知开关控制。只读核实 Mac mini 的审计（`finalize/` 和 `capacity/` 的 `notification-events.jsonl`）：12-01 06:00Z 之后各有约 340 次 `delivery-failed`，没有一次送达，与升级通知同一个失效 webhook 一致（审计不记状态码）。

处理：通知器跟随同一个 `escalation.channel`。`paseo-agent` 时用同一个幕僚长通道（排队送达；找不到目标或连不上主机可重试；发送报错按结果未知不重发，审计记 `delivery-unknown`）；`webhook` 时行为不变。摘要行的中文事件名：主会话收尾、容量、主会话换号、主会话换号计划、换号异常。这些事件仍不受升级通知页面开关控制，也不计入升级通知的连续失败告警。

## 不做
- 不改界面：编辑面板仍显示 webhook 设置和“发测试通知”（测试只发 webhook）。
- 不删除 webhook 通道代码，不改额度报警的 webhook。
- 消费方（super-agent 技能中收到升级通知后的处理）由主会话负责。

## 验证
- 单测：配置默认值、找目标（标签过滤、未归档、多个取最近）、消息格式、不发给自己、找不到目标告警、`send` 报错按结果未知处理。
- `npm run check`、`npm run test:daemon`。
- 真机（隔离 `PASEO_HOME`）：提问 → 目标会话收到排队消息；没有目标 → 告警；两个隔离守护进程互相登记后，A 的事件送到 B 上的目标会话。生产开关保持关闭，由主会话决定打开。
