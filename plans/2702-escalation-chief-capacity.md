# 2702 幕僚长通道：容量事件不发送

需求：fliggy-travel-ai/deepseek-harness#2702。修改 [2702-escalation-chief-channel.md](2702-escalation-chief-channel.md) 中“补充范围：收尾、容量、换号通知”一段对容量事件的处理。

## 背景

#118 部署后，主会话核实：容量事件（`capacity`）约每 9 分钟一条，每条带约 3KB 结构化负载。全部发给幕僚长会撑大它的上下文（约 160 条/天），幕僚长还会每条回复用户“不需要处理”。另外，通知器送达后不写审计，`capacity/notification-events.jsonl` 只有 `queued`，无法从审计确认送达。

## 决定（主会话）

1. `escalation.channel = paseo-agent` 时，容量事件只记录（审计 `recorded-only`），不发给幕僚长。幕僚长派发前用 `capacity.snapshot` 实时查。webhook 通道行为不变。
2. 主会话收尾、换号、换号计划、换号异常仍发给幕僚长。
3. 通知器送达后写 `delivered` 审计，只写阶段和事件名，与现有审计字段一致（两个通道都写）。
