# #122 开发自动化插件迁移方案

依据 [本仓库 #122](https://github.com/fliggy-travel-ai/paseo-develop-plugin/issues/122) 的 P1–P5 和 [DSH #2702](https://github.com/fliggy-travel-ai/deepseek-harness/issues/2702) 的实施指令。

## 插件仓库

- 根 `AGENTS.md` 只索引仓库入口、需求与复盘、开发、部署、验收和交付。需求、缺陷、改进都在本仓库开 Issue。保留外部消费方清单。接口变化写入本仓库 Issue，并在 DSH 开单通知消费方。
- `plugin-development` 管代码约束、开发检查、Paseo 升级和提交 PR。`plugin-deployment` 管单机安装、双机部署、读回和回滚。`plugin-verification` 管真实功能验收及记录。新增轻量 `retro`，用本仓库的 `retro` 标签跟踪提案和后续结果。
- `docs/feature-map.md` 按 `MODULES` 列全量模块，每个模块一节。每节写用户看见的行为、代码入口、测试、真机操作及通过判据、`machine.json` 开关和区块、已知限制。行为、模块或验收入口改变时在同一 PR 更新。
- 安装说明和模块开关归插件 README，真实心跳面板验收归验证技能，浏览器扩展操作归扩展 README。`provider_quotas` 的输出和读取规则归插件文档。`providers.defaults` 配置工具和原测试迁入插件 `scripts/` 和 `tests/`，并接入 `npm run check`。
- 云端会话限制归云端程序指南，已上线的超时兜底和网页作答按当前行为记载。任务概览的工具注入、写入权限和云端验证限制归模块文档。

## DSH 仓库

| 文件 | 改动 |
| --- | --- |
| `.agents/skills/dev-env-setup/assets/dev-automation-plugin/deploy.sh` | 删除。安装入口链接插件仓库的 `scripts/deploy.ts` 说明。 |
| `.agents/skills/dev-env-setup/assets/provider-defaults/configure.mjs`、`configure.test.mjs` | 删除本地副本。配置入口指向插件仓库。 |
| `.agents/skills/dev-env-setup/assets/paseo-plugins.md` | 含链接的一句介绍。保留其他插件的指引。 |
| `.agents/skills/dev-env-setup/SKILL.md` | 保留额度工具和心跳的调用规则、安装入口、云端启动片段与清单。插件行为、配置和验收细节链接插件指南。 |
| `.agents/skills/dev-env-setup/manifest.json` | 更新源码仓库名，保留云端产物固定版本、摘要和启动契约。 |
| `.agents/skills/dsh-model-assignment/SKILL.md` 和派发指引 | 保留派发所需的调用规则，输出格式链接插件指南。 |
| `.agents/skills/task-overview-report/SKILL.md` | 保留标签、工具输入、登记时机和工具缺失时的退路。注入条件、运行机制和未开放的写入权限链接模块文档。 |
| `.agents/skills/retro/SKILL.md` | 插件问题在插件仓库开带 `retro` 标签的 Issue。 |
| `docs/project-cluster.md`、`docs/project-cluster.zh.md` | 更新仓库名。保留项目簇介绍行，把开发流程自动化段落缩成一句并链接插件仓库。 |

## 台账与交付

- 从 DSH `retro-ledger` 读取 13 条提案。`kept` 和 `regressed` 各自开 Issue。`implemented` 合为一个 Issue，逐条保留编号、问题、建议和状态。DSH PR 写明原台账的标记方法，由主会话决定后续操作。
- 将 #2702 的 8 条提案分别开 Issue，标注预选「保留」，由用户在插件仓库确认。#2687 留给该需求的主会话。
- 插件运行 `npm run check`。DSH 按预推送规则执行相关检查，至少覆盖 `dev-env-check`，并按迁移关键词盘点剩余引用。两个 PR 互链。
- CI 通过后报告两条 PR、迁移 Issue 和待决事项。合并、部署和生产配置留给后续授权。
