---
name: plugin-deployment
description: 部署、读回或回滚 Mac mini 与 MacBook 上运行的「开发自动化」插件，或排查运行中的插件（加载失败、模块出错、事件没送达、额度或待办显示不对）时使用。
---

# 部署与排查开发自动化插件

两台主机各运行一个插件实例，安装 ID `github-subscriptions`，安装目录是该主机 Paseo 用户的 `~/.paseo/local-plugins/github-subscriptions`，状态目录是 `~/.paseo/github-subscriptions`。每台主机只能由运行该主机 Paseo 守护进程的 macOS 用户部署。在该主机上开一个 Paseo 终端，它以守护进程的用户运行：Mac mini 用本机 Paseo MCP 的 `create_terminal`；MacBook 在 Mac mini 的 Paseo 终端里运行 `paseo terminal create --host "$MACBOOK_PASEO_HOST" --cwd <家目录> --json`，再用 `paseo terminal send-keys` 和 `paseo terminal capture` 操作。隔离的 macOS 用户会话不能代替这个终端：它不能写安装目录，也可能不能监听端口或解析中转服务器地址。MacBook 离线（`list_hosts` 显示 `connecting` 或 `offline`）时，请用户唤醒 MacBook 并确认 Paseo 在运行。

部署用一份干净的检出：在该主机上把本仓库克隆或 `git worktree add --detach` 到临时目录，在其中的 `paseo-github-subscriptions/` 运行 `npm ci --ignore-scripts`。不要使用主机上已有的开发检出，它可能停在旧分支或有未提交的改动。部署结束后删除临时检出和终端。

## 部署

每台主机依次完成以下步骤，再换下一台。

1. **确认提交**：在临时检出中运行 `git fetch origin`，再运行 `git merge-base --is-ancestor <提交> origin/main`。退出码不为 0 时停止：只部署 `main` 上的提交。
2. **读现有角色**：读安装目录的 `.deployment.json`，取 `role` 和 `commit`。`role` 为 `null` 时用 `compat`。没有该文件时，读安装目录的 `shared/instance.ts`。记下旧提交，回滚要用。
3. **试运行**：在仓库的 `paseo-github-subscriptions/` 中运行 `node --experimental-strip-types scripts/deploy.ts --role <角色> --ref <提交> --resume-interrupted --dry-run`。核对输出的目录、提交、要检查的 Provider，以及重载后要发继续消息的候选会话。脚本报角色不一致时停止，请用户确认后才加 `--change-role`。
4. **部署并重载**：去掉 `--dry-run`，加 `--reload`，默认保留 `--resume-interrupted`。重载不等会话空闲：用户已同意部署或重载时，直接执行，由脚本记下并恢复被打断的会话；不要为了等会话空闲推迟部署。有会话正在运行插件托管的 Provider 时，脚本记下它们；重载后等这些会话的 Provider 恢复可用，再给被打断的会话各发一次继续消息，并逐个输出发送和确认结果。确定没送达的，脚本读回会话仍不在运行就重发一次；结果未知的不重发。退出码 3 表示有会话没有确认恢复：按输出中的会话逐个查看。结果未知的不要手动重发，先读该会话的记录再决定；Provider 没有恢复可用的，先按[排查](#排查)找原因，Provider 可用后再手动发一次。已知限制：脚本在重载命令前再读一次会话，只给这时仍在运行的会话发消息；但会话记录没有本轮结束原因，在再读和重载之间（约 1 秒）自己结束本轮的会话也可能收到一条继续消息。只在用户明确要求等会话空闲时去掉 `--resume-interrupted`：这时遇到运行中会话，脚本以退出码 2 停止。脚本把旧目录保留为 `<安装目录>.prev-<时间>`；新版本放到位后，按修改时间从新到旧只保留最近 3 份 `<安装目录>.prev-*` 备份并删除其余旧备份（可用 `--keep-backups` 或 `PASEO_DEPLOY_KEEP_BACKUPS` 配置保留份数，删除失败只记警告不影响部署）。
5. **读回与真机功能验收**：逐项满足才算完成（`deploy.ts` 只检查插件 `running` 与定时任务工作区模块，不代表改动功能可用）。
   - 脚本输出插件状态为 `running`；主实例或兼容实例还输出“定时任务工作区模块已运行”。
   - 安装目录 `.deployment.json` 的 `commit` 等于本次提交。
   - `paseo plugin logs github-subscriptions` 中本次重载之后没有模块注册失败或未捕获错误。
   - 用安装目录中的 `node --import ./tests/resolve-js-to-ts.mjs --experimental-strip-types scripts/rpc.ts modules.status '{}'` 确认目标模块处于运行状态，再按 [插件验证技能](../plugin-verification/SKILL.md) 执行本次改动对应模块的**端到端真机验收**（例如额度改动必须核对 `paseo usage ls --json` 覆盖全部已启用 Provider 及跨主机 `providers.quotas.fleet` 正常返回，不以 snapshot 无报错代替真实业务输出）。
6. **改机器配置**：本次改动需要改 `machine.json` 时，先备份，再按 `config/machine.example.json` 修改，重载后重新执行第 5 步真机验收。两台主机的 `machine.json` 各自维护，不整份复制。

两台主机都完成部署与真机验收后，把提交、主机、角色和验收证据写进本仓库 Issue。任一主机未验收或验收失败时，不得宣称完成。

## 回滚

1. 用部署步骤 2 记下的旧提交，按部署步骤 3 到 5 重新部署。从提交部署可以留下完整记录，优先于手动换回 `.prev-` 目录。
2. 新版本写入过旧版本不认识的状态字段时，先读 `README.md` 和 `docs/` 中关于该字段的回滚说明，按说明处理后再回滚。
3. 把回滚原因和读回结果写进本仓库 Issue。

## 排查

按现象从上往下查，每一步记下读到的原文，不凭推测下结论。

1. **加载状态**：`paseo plugin ls --json`。状态不是 `running` 时读 `paseo plugin logs github-subscriptions`。整个插件加载失败常见于 Provider ID、额度来源 ID 或 RPC 名与 Paseo 内置插件重名，按 [插件开发技能](../plugin-development/SKILL.md#paseo-升级) 处理。
2. **单个模块**：插件运行但功能缺失时，用第 5 步的 RPC 脚本调用 `modules.status`，读该模块的状态（运行、关闭、出错）和原因。状态为关闭时读 `machine.json` 的 `modules`；状态为出错时原因字段给出不合法的区块或注册错误。
3. **状态与快照**：用第 5 步的 RPC 脚本读模块快照，再读状态目录中的对应文件（文件名见 `README.md`「设置、凭据与状态」和 `docs/`）。输出时不打印令牌、邮箱和主机地址。
4. **跨主机功能**（语音、在场判定、停滞会话）：两台主机都要读回，并核对两边部署的提交相同。

确认是代码缺陷时，按 [插件开发技能](../plugin-development/SKILL.md) 修复，再从新提交部署。不直接修改安装目录中的文件。
