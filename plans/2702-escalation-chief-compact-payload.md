# 2702 幕僚长通道：精简结构化负载

需求：fliggy-travel-ai/deepseek-harness#2702。补充 [2702-escalation-chief-channel.md](2702-escalation-chief-channel.md) 中“消息第一行中文摘要 + 与 webhook 相同的结构化负载”一条。

## 背景

首条真实提问升级（12-02 04:08Z）的负载约 6KB：同一问题和选项在 `questionSummary`、`data.input`、`prompts` 中各重复一次。提问多时会撑大幕僚长的上下文。

## 决定（主会话）

只对幕僚长通道精简，webhook 负载不变：
- 保留 `schemaVersion`、`event`、`agentId`、`needId`、`serverId`、`workspaceTitle`、`requestId`、`answerVia`、`prompts`（问题、选项、answerKey 各一份）、`audience`、`presence`、`correlationKey`、`at`，以及合并通知的 `events`（成员同样精简）。
- 去掉 `data.input` 等原始数据、`questionSummary`（摘要行已含问题正文）、`paseo_agent_id` 等重复内容。
- 出错事件保留错误摘要，截断到约 500 字。
- 目标：单问提问负载不超过 1.5KB。

## 落地补充

- 另保留 `id`（通知编号，便于对照审计）。`answerKey` 与问题相同时不重复写。
- 收尾、换号、换号异常等事件的数据本来就小（会话编号、原因等），原样放在 `detail`，否则幕僚长看不到换号的新旧会话。
