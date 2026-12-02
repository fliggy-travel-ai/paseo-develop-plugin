# 客户端组件界面验收

预览直接挂载本插件的客户端入口与组件，使用 React Native Web、假 Paseo SDK、假 RPC 和主题夹具。此次检查八十四项全部通过，汇总见 `../summary.json`。覆盖宽窄布局、深浅主题、订阅与事件页面、错误和空状态、令牌、设置保存、两个会话胶囊、定时刷新及卸载清理。详细报告、截图和 GIF 由脚本写入本地 `out/`，不提交生成产物。

主会话复查了宽屏按会话分组、窄屏深色页面与面板、取消订阅清零流程，并在浏览器复查取消操作。截图见 `out/main-review-compact-dark.png` 和 `out/main-review-settings.png`。完整交互关键帧见 `out/frames/`，GIF 见 `out/gifs/`。

## 复现

先在插件根目录执行 `npm ci --ignore-scripts`，再进入本目录：

```sh
npm ci --ignore-scripts
npm run build
npm run serve
```

服务只监听 `127.0.0.1:4173`。另开终端，在本目录运行：

```sh
ego-browser nodejs < acceptance.js
python3 make_gifs.py
```

GIF 生成需要 Python Pillow 和 macOS 的黑体字体。验收脚本以当前目录为根目录，必须从本目录执行。验收脚本复用名为 `ghsub-ui-fixture-preview` 的专用 TaskSpace；已结束的用户空间不应自动接管。脚本会重建 `out/` 并覆盖旧证据，因此需要保留旧报告时先另存。

手动入口可带查询参数，例如 `?scene=shadow&layout=compact&theme=dark&route=screen:main`。主屏幕用 `route=screen:main`，主会话用 `route=agent:agent-main`。`escalation=chief|chief-missing|webhook` 打开升级通知模块并切换投递通道（幕僚长找到、找不到、webhook），配合 `route=screen%3Amain%3Fpage%3Danswer%26drawer%3Descalation` 直接打开升级通知编辑面板。`notifyAlert=finalize|recovered|off` 让收尾和容量模块运行：`finalize` 时两个模块都报告连续投递失败，页面顶部显示两条告警；`recovered` 时没有告警；`off` 时收尾模块在本机设置中已关闭，只显示容量模块的告警。所有订阅和令牌操作都针对夹具。

## 证据与范围

| 目录 | 内容 |
| --- | --- |
| `out/results.json` | 每个检查的名称、通过状态和说明 |
| `out/shots/` | 布局、主题、页面与错误场景 |
| `out/frames/` | 各交互步骤的关键帧 |
| `out/gifs/` | 胶囊取消、页面跳转、双会话、紧凑面板、令牌和设置流程 |

主题值由夹具提供，接近宿主主题。假宿主按 workspace/agent/id 区分胶囊，双会话检查只能证明插件与夹具交互正确。尚未在生产原生 Paseo、真实手机面板或真实双机中验收胶囊顺序、宿主目标隔离和系统布局。

本次没有连接生产守护进程，没有注册额外生产 host，没有操作用户的生产浏览器空间。

## 全局页面修复回归（2026-11-06）

全局页面不提供工作区状态上下文。订阅行改为显示订阅快照中的会话标题，不再调用 `useAgent`。预览的 `useAgent`、`useWorkspace` 改为抛出宿主相同错误，防止假宿主掩盖上下文缺失。

类型检查与预览构建通过。专项浏览器回归四项通过：胶囊进入全局页面、按会话分组、另一会话只显示自己的两个订阅、弹出层仅有一份。证据是 `out/hook-fix-results.json`、`out/hook-fix-session-grouping.png`、`out/hook-fix-second-session.png`。这些证据使用夹具，不覆盖之前的八十四项报告。

Mac Mini 已通过 `plugin reload` 热更新；原生 Paseo 中从胶囊进入全局页已成功显示真实订阅。用户报告的左上角重复弹层，在热更新前后均未复现，原因尚未确认。双会话夹具检查不能代替原生多标签页验证，因此重复弹层仍保留跟踪。

## 任务概览面板

`task-overview.html` 只渲染右侧栏「任务概览」面板，数据来自 `tests/ui/task-overview-scene.ts`（经推导核心生成的视图，内容对齐 `mockups/task-overview-sidebar-v2.html`）。`npm run build` 同时生成 `dist/task-overview.html`，不需要本地服务，直接用 `file://` 打开。

查询参数：`theme=light|dark`、`width=<面板宽度>`、`compact=1`（手机布局）、`scene=nomain`（非主会话工作区的空状态）、`select=<工单键>`（预选任务）、`part=<段号>`（只显示第几段，每段 700 像素，用于分段截图）。

截图用无头浏览器，例如：

```sh
"<浏览器可执行文件>" --headless=new --disable-gpu --no-first-run --user-data-dir=<临时目录> \
  --window-size=420,2460 --hide-scrollbars --force-device-scale-factor=2 --virtual-time-budget=4000 \
  --screenshot=<输出 png> "file://<本目录>/dist/task-overview.html?theme=dark&width=420"
```

预览是假宿主，不能代替真实 Paseo 中的右侧栏验收。

## 额度标签

查询参数 `quota=on|off|checking|estimated|recovered` 让主会话进入额度等待：自动继续开着且约 2 小时后继续、自动继续关着、重置时间未确认、只有消息原文中的重置时间（预计约 2 小时后恢复）、重置时间已过且自动继续关着。查询参数 `click=<文字>` 在渲染后点击第一个包含这段文字的可点元素，例如 `click=额度` 点开额度标签，供无头浏览器截图弹出层。输入框上方显示额度标签，点开是「额度恢复后自动继续」开关。不带此参数时没有额度标签。预览不渲染聊天消息，聊天中的额度卡片不在预览范围内。

截图用 `ego-browser nodejs` 打开 `?scene=live&route=agent:agent-main&quota=on`，点击标签和开关后截图。预览的图标是文字占位，勾选框上的 “Check” 字样不是插件界面的一部分。预览是假宿主，标签位置、宿主弹出层和真实会话状态仍要在真实 Paseo 中验收。
