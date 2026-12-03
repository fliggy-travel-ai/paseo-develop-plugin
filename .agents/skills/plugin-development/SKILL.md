---
name: plugin-development
description: 修改「开发自动化」Paseo 插件时使用：改已有功能或缺陷、新增模块、RPC、机器配置区块或界面，以及 Paseo 升级后同步复制文件和插件接口版本。
---

# 修改开发自动化插件

先读仓库根目录的 `AGENTS.md`，并按本技能的[插件约束](#插件约束)评审改动。以下命令都在 `paseo-github-subscriptions/` 中运行。

## 1. 定位

一次合并处理多张旧单时，先发范围核查页给用户。逐单写明问题是否属实、当前是否存在，以及建议实施、关闭或并入哪张单。用户确认范围后再实施。

从[功能地图](../../../docs/feature-map.md)找到模块。读模块的 `index.ts`、`shared/` 中的契约、关联测试和文档。确认模块 ID、RPC 方法、状态文件和 `machine.json` 区块。

主会话与子会话的判定在 `server/core/session-roles.ts`，停滞会话、免提醒、升级通知和事件转发共用它。改判定规则会同时改变这四个功能。

## 2. 决定改动位置

- **已有模块**：在模块目录内改。跨模块共用的逻辑放 `server/` 或 `server/core/`；服务端和客户端都要用的类型和纯函数放 `shared/`。
- **新模块**：建 `server/modules/<名称>/index.ts`，导出 `Module`（`id`、`label`、`defaultEnabled`、`appliesTo`、可选 `config`、`register`），加到 `server/modules/index.ts` 的 `MODULES`。`register` 返回清理函数。
- **新 RPC**：输入和输出用 zod 定义在 `shared/<功能>.ts`，客户端和服务端从同一文件导入。只有只读快照或已获用户同意的写操作才加入 `scripts/rpc-lib.ts` 的允许列表。
- **新机器配置区块**：在模块定义的 `config: { section, spec: { schema, fallback } }` 中声明，同时写进 `config/machine.example.json`。`tests/machine-example.test.ts` 检查样例能通过校验。
- **改界面**：组件放 `client/`，通过 `client/store.ts` 的共用 store 读快照。只用 React Native 原语。

改动涉及「替用户做决定的规则」或仓库外消费方用到的接口时，先停下来，在本仓库 Issue 中写明改动和影响，等用户决定后再继续。

子会话报告与需求原文理解不一致的行为差异时，主会话确认前先对照需求单写的要解决的场景，再判断这个差异会不会让该场景失效。例如需求 2653 要解决的场景是装了 better-paseo 的主机：聊天中没有额度卡片，额度标签是唯一能补开自动继续的入口，所以“额度已恢复后隐藏标签”的差异不能确认。

## 3. 测试

- 每个行为改动在 `tests/` 中加或改测试。依赖守护进程或文件系统的逻辑通过端口参数注入假实现，参考 `dispatch-finalize/finalize.ts` 的 `FinalizePort`。
- 按会话轮次、额度或升级状态做判断的逻辑，测试要包括会话在等待期间被心跳、订阅事件或其他会话的消息唤醒的情况。这些消息在时间线中不产生用户消息条目。
- 改容量或额度算法时，合并前用[实时快照试算](#实时快照试算)对比每个账号的席位。把试算结果贴到 PR。
- 改送达、RPC、重载或模块开关后的加载行为时，运行 `npm run test:daemon`。
- 改界面时，按 `validation/ui/README.md` 跑组件预览并录制 GIF，把 GIF 交给主会话核对界面。预览是假宿主，不能代替在真实 Paseo 中的验收。

## 4. 文档

- 行为改动在同一 PR 中更新文档：用户看到的行为写进 `OVERVIEW.md`，开发与运维事实写进 `README.md`，单个模块的详细规则写进 `docs/`。
- 改功能、模块或验收入口时，在同一 PR 更新[功能地图](../../../docs/feature-map.md)。
- 文档写当前行为，不写版本流水账。删除已失效的内容，不追加“本版改为”之类的段落。
- `plans/` 保存方案与确认记录，落地后不改写；结论变化时新增一份记录并在旧记录开头注明被哪份取代。
- 文档和代码注释用中文，按 ASD-STE100 简明风格书写。

## 5. 检查

完成标准，逐项满足：

- `npm run check` 通过。
- 改了入口、导入关系、模块注册或 Paseo 版本：`npm run check:paseo` 通过（需要本机安装 Paseo.app）。
- 改了复制的外部源码或升级了 Paseo：`npm run vendor:check` 通过。
- `git diff` 中没有 `shared/instance.ts` 的角色改动，没有 `validation/**/out/`、`node_modules/` 等生成文件。

## 6. 提交与交付

1. 从最新 `main` 建分支。一个需求一个 PR。以本仓库 Issue 关联方案、提交和 PR。
2. 用中文写 PR 标题和描述。列出改动、测试命令和结果、部署主机、重载和 `machine.json` 影响，以及要做的真机验收项。
3. CI 的 `check` 通过后才能合并。按[部署技能](../plugin-deployment/SKILL.md)从 `main` 部署已合并的提交，并按[验证技能](../plugin-verification/SKILL.md)在 Mac mini 和 MacBook 验收受影响功能。把结果写回本仓库 Issue。
4. 安装目录只接收从提交导出的文件。紧急修复也先提交。

派发部署时，写明目标主机、提交和角色。用试运行列出重载可能打断的会话。正式部署直接加 `--reload`。脚本会尝试恢复被打断的会话。

## 实时快照试算

在容量模块正在运行的主机上执行导出。用候选分支执行试算，复用导出的快照。

```sh
node --experimental-strip-types scripts/capacity-compare.ts export > capacity-input.json
node --experimental-strip-types scripts/capacity-compare.ts compare capacity-input.json
```

在 PR 写明快照时间、当前算法、覆盖情况和每个匿名账号的新旧席位。检查 `coverage.complete` 和 `coverage.unobservedHosts`。`coverage` 为 `null` 表示部署使用旧算法，快照只含旧算法输入。远端负载或额度不全时，补采完整快照后再核对阶段算法。试算使用快照里的额度、会话阶段和校准输入。改动涉及采样或阶段归类时，再核对这些输入的生成规则。

## 插件约束

以下约束由检查脚本或运行事故得出。违反时检查不一定报错，评审时逐条核对。

- **Paseo 上游与双向假设核对**：只用公开插件接口 `@getpaseo/plugin`、`@getpaseo/client`、`@getpaseo/protocol`，不修改 Paseo 本体。三个包固定为同一精确版本；`paseo-plugin.json` 的 `requirements.paseo` 写最低可用版本。Paseo 升级按 [Paseo 升级](#paseo-升级) 处理，既查新增防重名，也查上游移除或改名内置能力导致的静默漏采。
- **真机功能验证**：单测、`npm run check:paseo`、插件状态 `running` 和单条只读快照无报错，都不能代替真机端到端功能验证。每次改动或升级部署后，必须按 [插件验证技能](../plugin-verification/SKILL.md) 在 Mac mini 和 MacBook 分别核对受影响功能的真实业务输出；未完成真机验收或发现异常时，禁止宣称完成。
- **打包边界**：源码只放在 `client/`、`server/`、`shared/` 和两个入口文件。`shared/` 不依赖 Node 内置模块、`server/`、`client/` 和只给单侧用的 SDK。Paseo 用 `eval` 执行服务端包，打包源码中没有 `import.meta`、`__dirname`、`__filename`。`npm run boundaries` 静态检查这些规则；`npm run check:paseo` 做真实加载。
- **模块**：新功能写成模块，不改 `server/core/plugin.ts` 的组装顺序来实现功能。模块用 `context.services.daemon.ready()` 取共享连接，不另开本机连接。`register` 返回的清理函数停止计时器、订阅和子进程，并等已开始的写盘和通知处理结束；停止后不再写状态目录。连接守护进程的等待不能拖住插件停止。一个模块失败只停这个模块。
- **机器配置**：主机之间不同的值放在 `machine.json` 的模块区块中，用 zod 校验并给出默认值，同时更新 `config/machine.example.json`。默认值等于改动前的行为。新模块默认关闭，用户决定默认启用时才设为 `defaultEnabled: true`。区块不合法时只停用依赖它的模块。
- **两个实例**：仓库中的 `shared/instance.ts` 保持 `null`，部署脚本写入实际角色。注册 Provider 的模块用 `instance.hostsProviders` 判断，注册界面和其他功能的模块用主实例判断。
- **状态文件**：放在 `$PASEO_HOME/github-subscriptions` 下，目录 0700、文件 0600，用原子替换写入。文件损坏时报错并保留原内容。读不到配置、置顶状态或状态文件时，报出原因并停止有副作用的动作，不按默认值继续。迁移旧插件状态只复制，不删除原文件。
- **额度预测**。用消耗速度乘到窗口重置的剩余时长时，速度的回看时长应与剩余时长相当。测试覆盖窗口刚重置和忙时。
- **替用户做决定的规则**：代答、自动批准权限和自动继续，对验收、登录与安全验证、资金操作，以及数据、文件、工作树、账号、环境的清理、释放、归档和丢弃改动，一律保留人工处理。浏览器扩展只点“Allow once”。结果未知时不自动重发，也不记为成功。放宽其中任何一条前先请用户决定。
- **对外通知的失败告警**：给幕僚长、总控、外部服务或用户发通知的功能，连续投递失败时要在控制台显示可操作的告警。告警写出哪类通知、连续失败次数和最近一次原因，并给出处理入口（例如打开对应编辑面板的「查看」按钮）。只写审计或日志不算告警。计数复用 `server/modules/answer-escalation/delivery-health.ts` 的 `DeliveryHealth`，模块用 `context.alert` 登记告警，控制台从 `modules.status` 读取。结果未知也算一次失败，但仍不重发。测试覆盖达到阈值时出现告警、送达后消失；真机验收核对失败时可见和恢复后的状态。
- **模块告警跟随开关**：模块的告警（提示条、徽标、标题栏数字、侧栏红点）只在模块运行时显示。模块关闭后撤下这个模块的全部告警，本机设置已关闭、重载还没生效时也撤下；重新开启后按当前状态重新显示。服务端用 `context.alert` 登记，`modules.status` 只给运行中的模块返回 `alert`；客户端按 `isModuleOff` 或 `runningModuleAlerts` 判断，不显示已关闭模块的快照错误。测试和真机验收覆盖关闭和重新开启两步。
- **改变去向时同步编辑面板**：改变通知或配置的去向（例如投递通道从 webhook 改为幕僚长会话、配置项搬到另一个区块或另一台主机）时，在同一 PR 中逐项检查并修改：编辑面板显示的目标和可编辑项、保存后读回的值、测试通知的实际接收者。三处都按新去向工作，才算改完。界面 GIF 和真机验收都覆盖这三处。
- **隐私**：源码、测试、文档和提交的验收材料中不写邮箱、真实账号、主机地址、个人路径和令牌。测试数据所在行写 `scan-allow`。日志不记录令牌和命令内容。
- **客户端**：只用 React Native 原语，TypeScript 不引入 DOM 库。界面文案用中文。

## Paseo 升级

Paseo 应用升级后，插件可能因为接口变化、内置插件重名而整体加载失败（0.17 内置 `antigravity` 额度来源与本插件同名曾导致整个插件停止），也可能因上游移除内置能力而出现功能静默缺失（0.18 移除内置 Antigravity 额度来源后，本插件的跳过规则曾导致默认账号漏采）。

1. 读新版本内置插件列表及其 `index.server.ts`，双向核对：既确认本插件注册的 Provider ID、额度来源 ID 和 RPC 名没有与内置插件重名，也确认本插件跳过或依赖的内置来源（如 `coveredByOfficialUsage`、`builtinSources`）未被上游移除或改名。
2. 把 `package.json` 中三个 `@getpaseo/*` 包改成新版本的同一精确版本，运行 `npm install` 更新锁文件。只有用到新接口时才提高 `paseo-plugin.json` 的 `requirements.paseo`。
3. 运行 `npm run vendor:check`。`server/vendor/paseo-*` 有差异时，从新版本重新复制并更新 `scripts/paseo-vendor.ts` 中的版本。`providers-antigravity/acp/` 以新版本内置 `antigravity-provider` 的源文件为准重新复制，只保留 OVERVIEW 中登记的差别。
4. 运行第 5 节的全部检查，`check:paseo` 必须用新版本的 Paseo.app。
5. 在 README「兼容与安装」中更新实测过的版本。
