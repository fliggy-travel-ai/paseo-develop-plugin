---
name: plugin-verification
description: 开发自动化插件每次改动、部署或 Paseo 升级后做真机功能验收时使用。用于防止只看单测和 running 状态导致线上功能静默失效。
---

# 验证开发自动化插件功能

本技能规定代码改动、部署或 Paseo 升级后的**真机功能验收**步骤。所有改动都必须按本技能在真实主机上核对业务结果，不能跳过。

## 核心红线

- **单测和静态检查不能替代真机验收**：`npm run check`、`npm run check:paseo`、假环境夹具和预览 GIF 只能证明代码可编译、契约通过，不能证明真实主机上的环境、代理、凭据存储和 Paseo 实际版本行为一致。
- **插件 `running` 不能替代功能可用**：`deploy.ts` 只校验插件状态为 `running` 和定时任务工作区模块运行，不会发现额度静默漏采、远端超时、账号串号或界面数据错误。
- **双机都要验**：Mac mini 和 MacBook 的 Paseo 版本、代理配置、登录方式（钥匙串与隔离文件）和 `machine.json` 启用模块各不相同。两台主机都要逐台验收，不能只验一台推另一台。
- **未验完或未通过不得宣称完成**：任一项失败、超时或因环境受限未验证时，必须如实报告失败项或未验项；线上已受损时按 [部署技能](../plugin-deployment/SKILL.md#回滚) 立即回滚。

## 通用验收流程

1. **先记基线（复现问题）**：改缺陷前先在受影响主机记下复现现象（命令与原始摘要），避免改完后无法对比是否真的修复。
2. **确认代码已真实上线**：每台主机核对 `~/.paseo/local-plugins/github-subscriptions/.deployment.json` 的 `commit` 等于目标提交，且 `paseo plugin logs github-subscriptions` 在本次重载之后没有模块注册失败或未捕获错误。
3. **核对模块运行状态**：在安装目录运行 `node --import ./tests/resolve-js-to-ts.mjs --experimental-strip-types scripts/rpc.ts modules.status '{}'`，确认本次涉及的模块处于运行状态且无配置报错。
4. **执行受影响模块的端到端验收**：按下方「按模块验收矩阵」在两台主机分别执行真实查询或触发操作，核对**实际业务输出**。
5. **留存验收记录**：把主机、提交号、执行的命令、通过判据和脱敏结果摘要写入 PR 描述或 DSH 需求 Issue（不写邮箱、令牌、真实主机地址和个人路径）。

## 按模块验收矩阵

每次改动涉及下表中的哪一类，就必须逐条执行对应验收项。

### 1. 额度来源、额度拦截与跨主机额度查询

涉及模块：`usage.providerQuotas`、`usage.claudeAccounts`、`providers.quotaGate`、`providers.quotaTool`。

1. **逐主机覆盖率对账**：在 Mac mini 和 MacBook 分别运行 `paseo provider ls --json` 与 `paseo usage ls --refresh --json`（如只验证缓存可读可先不带 `--refresh`）。逐个核对：
   - 每个已启用且本插件或内置来源应覆盖的 Provider，在 `usage ls` 中都必须出现对应条目，不得静默缺失；
   - 对应条目的 `report.status` 为 `available` 且返回有效 `windows` / `balances`（已知耗尽或登录过期账号须明确返回对应错误类别，而不是静默消失）。
2. **跨主机去重不掩盖单机漏采**：调用 `scripts/rpc.ts providers.quotas.fleet '{}'` 或会话内 `provider_quotas(includeUnavailable: true)`：
   - 核对顶部主机行两台主机均为 `ok`，无超时报错；
   - 结合第 1 步的单机 `usage ls`，确认每台主机本身都能独立采到额度，而不是靠另一台同账号主机去重“代填”。
3. **多账号不串号**：同一类型存在默认账号和隔离账号时，核对各账号返回的窗口剩余比例或重置时间彼此独立，未被默认钥匙串覆盖。

### 2. Paseo 升级或内置插件变更

1. **双向核对内置插件**：在两台主机查看 `/Applications/Paseo.app/Contents/Resources/builtin-plugins/` 及其 `index.server.ts`：
   - **查新增**：确认没有与本插件同名的 Provider ID、额度来源 ID 或 RPC（防重名导致插件整体停止）；
   - **查删除与改名**：确认本插件跳过或依赖的内置来源（如 `coveredByOfficialUsage`、`builtinSources`）在当前 Paseo 版本上仍真实存在；若上游已移除，立即补回对应覆盖逻辑。
2. **核对双机 Paseo 版本**：记录 Mac mini 和 MacBook 各自的 Paseo 版本，在两台主机分别跑受影响模块的端到端验收。

### 3. Provider 注册与账号接入

涉及模块：`providers.antigravity`、`providers.cloudSession`、`providers.cloudGateway`、`providers.defaults`、`providers.toolPermissions`。

- 不能只看 `paseo provider ls --json` 为 `available`（状态检查常只校验 CLI 版本）。
- 必须用 `paseo provider diagnostic <providerId> --json` 核对实际命令路径、环境与模型列表，并验证对应账号的额度查询或真实会话初始化无报错。

### 4. 侧栏徽标与客户端界面

涉及模块：`workspace.status`、`client/`。

- 在两台主机调用对应只读快照 RPC（如 `workspace-status.snapshot`），拿返回数字与 `paseo agent ls` / `paseo schedule ls` 等原生命令结果逐项对账；
- 确认真实 Paseo 客户端界面可见且数据与 RPC 一致，不以离线预览替代真机验收。

### 5. GitHub 订阅、问答、待办、心跳、定时任务与容量

涉及模块：`github`、`answer.*`、`todo*`、`heartbeats`、`schedules.workspaces`、`dispatch.finalize`、`capacity.mainSessions`、`ops.hostDisk`。

- 除 `modules.status` 外，运行 `scripts/rpc.ts <模块快照方法> '{}'` 核对状态字段与目标行为一致；
- 涉及跨主机转发的功能（问答在场判定、待办总览、停滞会话、侧栏状态），必须核对两台主机部署的提交号相同，并在发起端验证远端数据已真实汇聚。

## 验收报告格式

交付给用户或写入需求 Issue 时，按以下结构如实给出结论（脱敏输出）：

- **提交与主机**：部署的提交号，以及 Mac mini、MacBook 各自的部署状态与 Paseo 版本。
- **实机验证项**：逐条列出执行的命令/接口、预期结果和实际结果。
- **日志检查**：本次重载后 `paseo plugin logs github-subscriptions` 是否零报错。
- **未验证或受限项**：如有未覆盖场景，明确写清原因，不省略。
