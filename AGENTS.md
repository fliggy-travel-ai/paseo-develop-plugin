# 开发自动化插件仓库

`paseo-develop-plugin` 属于 [DeepSeek Harness 项目簇](https://github.com/fliggy-travel-ai/deepseek-harness/blob/master/docs/project-cluster.zh.md)。

## 入口

- [功能地图](docs/feature-map.md)按模块索引功能、源码、测试、配置与真机验收。改动涉及的条目在同一 PR 更新。
- [插件运维说明](paseo-github-subscriptions/README.md)和[用户说明](paseo-github-subscriptions/OVERVIEW.md)对应 `paseo-github-subscriptions/`。插件 ID 是 `github-subscriptions`，侧栏名是「开发自动化」。
- [云端会话](paseo-cloud-session/README.md)对应转发程序，正式实现位于 `paseo-cloud-session/cloud/`。
- [方案与确认记录](plans/)以本仓库 Issue 号开头。

## 需求与复盘

需求、缺陷和复盘改进都在本仓库开 Issue。PR、提交和方案关联同一个本仓库 Issue。插件需求收尾时，按 [retro 技能](.agents/skills/retro/SKILL.md)生成复盘页；复盘提出的改进在本仓库开 Issue 跟踪，不写到其他仓库。

修改外部接口时，在本仓库 Issue 写明影响，并在 DSH 开 Issue 通知消费方。消费方包括：

- 总协调会话的 `super-agent` 技能使用 `scripts/rpc.ts` 和会话标签 `role=main`、`need`、`dsh.lb`。
- DSH 的 `dev-env-setup` 技能链接本仓库的安装入口，云环境使用固定的转发程序构件。
- DSH 主会话使用 `github_subscribe` 订阅事件和按工具指引发评论，使用 `provider_quotas` 选择派发账号。
- DSH 的 `task-overview-report` 技能使用 `task_overview_register`、`task_overview_update`、`task_overview_get`。复盘读取 `task-overview.events`。

## 技能与检查

- [开发](.agents/skills/plugin-development/SKILL.md)管代码约束、开发检查、上游升级和提交 PR。插件目录运行 `npm ci --ignore-scripts` 和 `npm run check`。
- [部署](.agents/skills/plugin-deployment/SKILL.md)管安装、读回、排查和回滚。以 `scripts/deploy.ts` 从提交部署。
- [验证](.agents/skills/plugin-verification/SKILL.md)管 Mac mini 和 MacBook 的端到端功能验收。双机验收通过后记录结果到本仓库 Issue。
- [复盘](.agents/skills/retro/SKILL.md)管插件改进及实施后的效果。
