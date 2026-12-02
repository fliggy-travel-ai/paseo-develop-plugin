import { createRoot } from 'react-dom/client';
import { AppRegistry } from 'react-native';
import { createPreview } from '../../tests/ui/host.tsx';

const params = new URLSearchParams(location.search);
const options = {
  scene: params.get('scene') ?? 'shadow',
  layout: params.get('layout') === 'compact' ? 'compact' : 'wide',
  theme: params.get('theme') === 'dark' ? 'dark' : 'light',
  route: params.get('route') ?? 'agent:agent-main',
};

document.getElementById('banner').innerHTML =
  `<b>FIXTURE 预览（react-native-web + 假守护进程）· 不是 Paseo 生产原生验收</b> · 场景 ${options.scene} · ${options.layout === 'wide' ? '宽屏' : '窄屏'} · ${options.theme === 'dark' ? '深色' : '浅色'} · 主题色为近似值`;
document.getElementById('root').className = options.layout;
document.body.className = options.layout;

// 记录控制台输出，用来核对令牌没有被写进日志。
const consoleLog = [];
for (const level of ['log', 'info', 'warn', 'error']) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    consoleLog.push(`${level}: ${args.map((item) => (item instanceof Error ? item.message : typeof item === 'string' ? item : JSON.stringify(item))).join(' ')}`);
    original(...args);
  };
}

const { App, handle } = createPreview(options);
if (params.get('membership') === 'off') {
  const quotaModule = handle.daemon.machineSettings.modules.find(module => module.id === 'usage.claudeAccounts');
  quotaModule.enabled = false;
  quotaModule.state = 'off';
}
// ?quota=on|off|checking|estimated|recovered：主会话在等额度，输入框上方显示额度标签。
// on/off：已排上任务，约 2 小时后继续，自动继续开或关；checking：重置时间未确认；
// estimated：只有消息原文中的重置时间；recovered：重置时间已过，自动继续关着。
const quota = params.get('quota');
if (quota) {
  const phases = { on: 'waiting', off: 'waiting', checking: 'checking', estimated: 'estimated', recovered: 'recovered' };
  const retryAt = { checking: null, recovered: Date.now() - 10 * 60_000 };
  handle.daemon.quotaWaits = [{
    agentId: 'agent-main',
    phase: phases[quota] ?? 'waiting',
    retryAt: quota in retryAt ? retryAt[quota] : Date.now() + (2 * 60 + 5) * 60_000,
    autoResume: quota !== 'off' && quota !== 'recovered',
  }];
}
// ?escalation=chief|chief-missing|webhook：升级通知模块开启，编辑面板分别显示“找到幕僚长会话”“找不到幕僚长会话”和 webhook 原样。
const escalationScene = params.get('escalation');
if (escalationScene) {
  const module = handle.daemon.machineSettings.modules.find(item => item.id === 'answer.escalation');
  module.enabled = true;
  module.state = 'running';
  const base = { workspaceLabel: '幕僚长', agentLabels: { role: 'coordinator' } };
  handle.daemon.escalation = {
    ...handle.daemon.escalation,
    enabled: true,
    status: 'running',
    channel: escalationScene === 'webhook' ? 'webhook' : 'paseo-agent',
    target: escalationScene === 'chief'
      ? { found: true, agentId: 'agent-chief', title: '【总协调】幕僚长', host: '示例 Mac mini', ...base, error: null }
      : escalationScene === 'chief-missing'
        ? { found: false, agentId: null, title: null, host: null, ...base, error: null }
        : null,
  };
}
// ?notifyAlert=finalize|recovered|off：收尾通知模块运行中且连续投递失败（页面顶部显示告警）、已恢复（没有告警）、
// 本机设置中已关闭但服务端仍报告告警（告警跟随开关，不显示）。
const notifyAlert = params.get('notifyAlert');
if (notifyAlert) {
  const off = notifyAlert === 'off';
  handle.daemon.machineSettings.modules.push(
    { id: 'dispatch.finalize', label: '主会话收尾', enabled: !off, state: 'running', reloadRequired: true },
    { id: 'capacity.mainSessions', label: '主会话容量', enabled: true, state: 'running', reloadRequired: true },
  );
  if (notifyAlert !== 'recovered') {
    handle.daemon.moduleAlerts['dispatch.finalize'] = '收尾通知已连续 3 次投递失败（最近一次：找不到幕僚长会话）';
    handle.daemon.moduleAlerts['capacity.mainSessions'] = '容量和换号通知的 Webhook 鉴权被拒绝（HTTP 401），已连续 5 次投递失败，请在升级通知中更换鉴权信息';
  }
  if (off) delete handle.daemon.moduleAlerts['capacity.mainSessions'];
}
// ?click=<文字>：渲染后点击第一个包含这段文字的可点元素，例如点开额度标签，用于无头浏览器截图弹出层。
const clickText = params.get('click');
if (clickText) {
  setTimeout(() => {
    const target = [...document.querySelectorAll('[role="button"], [tabindex="0"]')].reverse().find(element => element.textContent?.includes(clickText));
    target?.click();
  }, 1500);
}
handle.consoleLog = consoleLog;
window.__ghsub = {
  options,
  daemon: handle.daemon,
  registry: handle.registry,
  consoleLog,
  dispose: () => handle.dispose(),
  /** 供验收脚本读取：当前注册的胶囊、事件序列、令牌调用记录（不含令牌内容）。 */
  report: () => ({
    pills: [...handle.registry.pills.values()].map((pill) => `${pill.agentId}:${pill.id}`),
    pillLabels: [...handle.registry.pills.values()].map((pill) => pill.button.label),
    events: handle.registry.events.slice(),
    screens: [...handle.registry.screens.keys()],
    sidebar: [...handle.registry.sidebar.keys()],
    rpc: handle.daemon.log.map((entry) => `${entry.name} ${entry.summary}`),
  }),
};
AppRegistry.registerComponent('App', () => App);
AppRegistry.runApplication('App', { rootTag: document.getElementById('root') });
