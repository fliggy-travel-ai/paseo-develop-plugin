# Provider 额度查询

`provider_quotas` 是只读会话工具。它并行查询本机与已配对在线主机的 Provider 额度、magpie 上游和运行中会话数。工具按实际底层账号去重。身份未知的账号和本地代理按主机隔离。调用时无需指定主机。

| 参数 | 用途 | 默认值 |
| --- | --- | --- |
| `kind` | 只显示指定 Provider 类型 | 全部 |
| `concurrencyTarget` | 运行会话数达到该值时标「高」 | 3 |
| `refresh` | 刷新额度 | false |
| `includeUnavailable` | 同时显示不可用账号与主机上的不可用账号条目 | false |

共享窗口余量低于 1% 时标为 `blocked`。1% 及以上可通过该阈值检查。已耗尽、代理查询失败等情况另行判断。

## 输出

- 顶部主机行用 `H1`、`H2` 显示真实 `serverId`、名称和状态。离线、超时或插件缺失显示「失败」。状态「ok,会话失败」表示额度可读，但该主机的并发未知，显示 `?`。
- 账号表按派发建议排序。建议为 `prefer`、`normal`、`throttle`、`unknown` 或 `blocked`。表中显示原始窗口名称、剩余百分比、UTC 重置时间、非默认节奏标签和原单位余额。当天的 UTC 时间可省略日期。错误或额外拦截原因显示在「备注」列。
- 「并发」是运行中的会话数。达到阈值时标「高」。「主机/providerId」用 `H#/providerId` 标记可选主机，非零负载附 `(N)`。依据顶部主机行取得对应的 `serverId`。默认隐藏不可用账号和同账号的不可用主机条目，末尾报告隐藏账号数。
- 程序和脚本可用 `providers.quotas.fleet` 读取 JSON。本机数据由 `providers.quotas.local` 提供。

汇报时保留采集时间、主机状态、余量、重置时间、建议、负载和错误。余额使用原单位。输出不含账号凭据。

## 模块与来源

- `providers.quotaTool` 默认开启。各主机主实例都要开启才能汇总各自的数据。
- 在 `machine.json` 的 `modules` 中开启 `usage.providerQuotas`，按 `providerQuotas.sources` 选择其他 Provider 额度来源。重载后核对「设置 → 用量」、侧栏摘要和查询结果。
- Claude 的五小时与周窗口由 `usage.claudeAccounts` 的 `claude-accounts` 来源提供。
- Paseo 0.19.0 的内置 Antigravity 来源只在显式刷新时查询。来源尚未取得报告时，工具显示额度未知。已配置多账号来源时，工具优先使用对应 Provider 的报告。
- Token Hub 的 OpenCode 复用本机 `opencode-token-switch` 来源，与千问办公等应用共享积分池。没有有效登录时显示未知。
- CLI 指向本机回环 magpie 代理时，工具读 `GET /v1/magpie/quotas`，在窗口与余额列标「代理上游」。代理无响应时在备注报错并标 `blocked`。

来源配置见[用户说明](../OVERVIEW.md#其他-provider-额度来源)，单机和跨机对账见[验证技能](../../.agents/skills/plugin-verification/SKILL.md#1-额度来源额度拦截与跨主机额度查询)。
