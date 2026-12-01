import { createRoot } from 'react-dom/client';
import { AppRegistry, Text, View } from 'react-native';
import { createTaskOverviewPanel } from '../../client/task-overview/panel.tsx';
import { headerLabel } from '../../client/task-overview/defaulter.ts';
import { noMainView, sceneView, SCENE_NOW } from '../../tests/ui/task-overview-scene.ts';

// 任务概览面板夹具预览：假 store 直接给出推导好的视图。不是 Paseo 原生验收。
const params = new URLSearchParams(location.search);
const themeName = params.get('theme') === 'dark' ? 'dark' : 'light';
const width = Number(params.get('width') ?? 400);
const compact = params.get('compact') === '1';
const scene = params.get('scene') ?? 'main';

const themes = {
  light: { colors: { surface0: '#ffffff', surface1: '#f6f6f6', surface2: '#ececee', border: '#e4e4e7', foreground: '#1f1f22', foregroundMuted: '#8a8a90', accent: '#2f6bf0', accentForeground: '#ffffff', statusSuccess: '#2e9a52', statusWarning: '#c27a07', statusDanger: '#d6403a' } },
  dark: { colors: { surface0: '#151517', surface1: '#1c1c1f', surface2: '#2b2b2f', border: '#303035', foreground: '#ececef', foregroundMuted: '#8e8e95', accent: '#5b8cff', accentForeground: '#ffffff', statusSuccess: '#4cc274', statusWarning: '#e3a33b', statusDanger: '#ff6b66' } },
};
const theme = themes[themeName];
const view = scene === 'nomain' ? noMainView() : sceneView();
const workspaceId = view.workspaceId;
const log = [];
const fixedState = { mains: new Map([[workspaceId, { workspaceId, agentId: 'agent_main', need: '2643' }]]), mainsError: null, views: new Map([[workspaceId, { view, error: null }]]) };
const store = {
  getState: () => fixedState,
  subscribe: () => () => {},
  retain: () => () => {},
  requestLink: async (_ws, agentId) => { log.push(`request-link ${agentId}`); return { sent: true, reason: null }; },
};
// 固定时钟，截图稳定。
const RealDate = Date;
Date.now = () => SCENE_NOW;

const Panel = createTaskOverviewPanel(store);
let tabState = params.get('select') ? { selected: params.get('select') } : undefined;
// 分段截图：part=N 时只显示第 N 段（每段 700 像素），避免长图。
const part = params.get('part');
function App() {
  const content = (
    <View style={{ width, backgroundColor: theme.colors.surface0 }}>
      <View style={{ flexDirection: 'row', gap: 12, alignItems: 'center', paddingHorizontal: 12, height: 34, borderBottomWidth: 1, borderBottomColor: theme.colors.border, backgroundColor: theme.colors.surface1 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>文件</Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>变更</Text>
        <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: '600' }}>任务概览</Text>
        <View style={{ flex: 1 }} />
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>标题栏按钮：{headerLabel(view.attention.badge)}</Text>
      </View>
      <View style={{ height: scene === 'nomain' ? 360 : 7000 }}>
      <Panel
        workspaceId={workspaceId}
        theme={theme}
        host={{ id: 'srv_mini', label: 'Mac mini' }}
        layout={{ compact, platform: 'web' }}
        navigation={{ openAgent: input => log.push(`open-agent ${input.agentId} ${input.serverId}`), openWorkspace: () => {} }}
        params={{}}
        revision={0}
        context="workspace"
        tab={{ state: tabState, setState: next => { tabState = next; }, setModified: () => {} }}
      />
      </View>
    </View>
  );
  if (part === null) return content;
  return (
    <View style={{ width, height: 850, overflow: 'hidden' }}>
      <View style={{ marginTop: -Number(part) * 700 }}>{content}</View>
    </View>
  );
}
window.__taskOverview = { log, RealDate };
AppRegistry.registerComponent('App', () => App);
AppRegistry.runApplication('App', { rootTag: document.getElementById('root') });
// 截图脚本从标题读内容高度。
setInterval(() => {
  // 面板内部是滚动区：取最高的滚动内容高度加上顶部标签栏。
  const scrollers = [...document.querySelectorAll('div')].filter(el => ['auto', 'scroll'].includes(getComputedStyle(el).overflowY));
  const content = Math.max(0, ...scrollers.map(el => el.firstElementChild?.getBoundingClientRect().height ?? 0));
  document.title = `h=${scene === 'nomain' ? 394 : 34 + content}`;
  document.body.style.background = theme.colors.surface0;
}, 250);
