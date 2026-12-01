import assert from 'node:assert/strict';
import test from 'node:test';
import { createExplorerDefaulter, headerLabel } from '../client/task-overview/defaulter.ts';
import { defaultViewMode, layoutGraph, NODE_H, NODE_W, polyline } from '../client/task-overview/layout.ts';
import { createTaskOverviewStore, mainWorkspacesOf } from '../client/task-overview/store.ts';
import { contextUnknownText, openAgentPlan, openHttpsUrl, secondaryLoopLabel, tint } from '../client/task-overview/format.ts';
import { syncHeaderButtons } from '../client/task-overview/header-buttons.ts';
import type { TaskOverviewState } from '../client/task-overview/store.ts';
import { emptyTaskOverviewView } from '../shared/task-overview-derive.ts';
import { sceneView } from './ui/task-overview-scene.ts';

/** 任务概览右侧栏的客户端逻辑：布局、默认视图、主会话工作区、订阅引用计数、一次性默认选中。 */

test('polyline 把直角拐点拆成水平段和竖直段，跳过零长度段', () => {
  const segments = polyline([{ x: 10, y: 0 }, { x: 10, y: 20 }, { x: 10, y: 20 }, { x: 40, y: 20 }, { x: 40, y: 50 }]);
  assert.deepEqual(segments, [
    { dir: 'v', x: 10, y: 0, length: 20 },
    { dir: 'h', x: 10, y: 20, length: 30 },
    { dir: 'v', x: 40, y: 20, length: 30 },
  ]);
});

test('layoutGraph 按层居中排布，相邻层的边落在下游顶边，跨层的边走左侧边道', () => {
  const layout = layoutGraph({
    layers: [['a'], ['b', 'c'], ['d']],
    edges: [{ from: 'a', to: 'b' }, { from: 'a', to: 'c' }, { from: 'b', to: 'd' }, { from: 'a', to: 'd' }],
    waitEdges: [{ from: 'c', to: 'b' }],
  }, 400);
  assert.equal(layout.width, 400);
  const a = layout.nodes.get('a')!;
  const b = layout.nodes.get('b')!;
  const c = layout.nodes.get('c')!;
  assert.equal(a.layer, 0);
  assert.equal(b.y, c.y);
  assert.ok(Math.abs((b.x + c.x + NODE_W) / 2 - 200) < 0.01, '第二层居中');
  const ab = layout.edges.find(edge => edge.from === 'a' && edge.to === 'b')!;
  assert.deepEqual(ab.arrow, { x: b.x + NODE_W / 2, y: b.y });
  assert.ok(ab.segments.every(segment => segment.dir === 'h' || segment.dir === 'v'));
  const ad = layout.edges.find(edge => edge.from === 'a' && edge.to === 'd')!;
  const lane = Math.min(...ad.segments.map(segment => segment.x));
  assert.ok(lane < c.x && lane < b.x, '跨层边从左侧边道绕开中间层');
  const wait = layout.edges.find(edge => edge.kind === 'wait')!;
  assert.equal(wait.from, 'b', '等待边从被等的任务画向等待的任务');
  assert.equal(layout.height, 18 + 2 * (NODE_H + 40) + NODE_H + 14);
});

test('layoutGraph 内容比栏宽时撑宽画布，由外层横向滚动', () => {
  const layout = layoutGraph({ layers: [['a', 'b', 'c', 'd']], edges: [], waitEdges: [] }, 200);
  assert.ok(layout.width > 200);
});

test('defaultViewMode：手机、窄栏、30 个以上任务默认列表', () => {
  assert.equal(defaultViewMode({ compact: true, width: 500, tickets: 3 }), 'list');
  assert.equal(defaultViewMode({ compact: false, width: 359, tickets: 3 }), 'list');
  assert.equal(defaultViewMode({ compact: false, width: 360, tickets: 29 }), 'graph');
  assert.equal(defaultViewMode({ compact: false, width: 420, tickets: 30 }), 'list');
  assert.equal(defaultViewMode({ compact: false, width: null, tickets: 3 }), 'graph');
});

test('mainWorkspacesOf 只取带 need 或 issue 标签、未归档的主会话', () => {
  const mains = mainWorkspacesOf([
    { agent: { id: 'm1', workspaceId: 'w1', archivedAt: null, labels: { role: 'main', need: '2643' } } },
    { agent: { id: 'm2', workspaceId: 'w2', archivedAt: null, labels: { role: 'main', issue: '77' } } },
    { agent: { id: 'm3', workspaceId: 'w3', archivedAt: null, labels: { role: 'main' } } },
    { agent: { id: 'm4', workspaceId: 'w4', archivedAt: '2026-12-01T00:00:00Z', labels: { role: 'main', need: '1' } } },
    { agent: { id: 'c1', workspaceId: 'w5', archivedAt: null, labels: { role: 'module', need: '2643' } } },
  ]);
  assert.deepEqual([...mains.keys()], ['w1', 'w2']);
  assert.equal(mains.get('w2')!.need, '77');
});

test('headerLabel：没有卡点时不写数字', () => {
  assert.equal(headerLabel(0), '任务概览');
  assert.equal(headerLabel(2), '任务概览 · 2');
});

test('tint 只换算十六进制主题色，其他格式退回后备色', () => {
  assert.equal(tint('#ff0000', 0.5, 'x'), 'rgba(255, 0, 0, 0.5)');
  assert.equal(tint('#0f0', 0.1, 'x'), 'rgba(0, 255, 0, 0.1)');
  assert.equal(tint('rgb(1,2,3)', 0.1, 'x'), 'x');
});

function fakeClient() {
  const subscriptions: Array<{ input: { workspaceId: string }; onEvent: (event: { view: unknown }) => void; released: boolean }> = [];
  const rpcCalls: Array<{ name: string; input: unknown }> = [];
  return {
    subscriptions,
    rpcCalls,
    client: {
      paseo: { agents: { list: async () => ({ entries: [{ agent: { id: 'm1', workspaceId: 'w1', archivedAt: null, labels: { role: 'main', need: '2643' } } }], pageInfo: { hasMore: false } }) } },
      rpc: async (contract: { name: string }, input: unknown) => {
        rpcCalls.push({ name: contract.name, input });
        if (contract.name === 'task-overview.mark-explorer-default') return { already: false };
        return { sent: true, reason: null };
      },
      subscribe: (_contract: unknown, input: { workspaceId: string }, onEvent: (event: { view: unknown }) => void) => {
        const entry = { input, onEvent, released: false };
        subscriptions.push(entry);
        const handle = Object.assign(() => { entry.released = true; }, { ready: Promise.resolve(), release: async () => { entry.released = true; } });
        return handle;
      },
    },
  };
}

test('store 按工作区引用计数共用一个订阅，最后一个释放时取消订阅并清掉视图', async () => {
  const fake = fakeClient();
  const store = createTaskOverviewStore(fake.client as never);
  const releaseA = store.retain('w1');
  const releaseB = store.retain('w1');
  assert.equal(fake.subscriptions.length, 1);
  const view = sceneView();
  fake.subscriptions[0]!.onEvent({ view });
  assert.equal(store.getState().views.get('w1')?.view, view);
  releaseA();
  assert.equal(fake.subscriptions[0]!.released, false);
  releaseB();
  releaseB();
  assert.equal(fake.subscriptions[0]!.released, true);
  assert.equal(store.getState().views.has('w1'), false);
  await store.refreshMains();
  assert.deepEqual([...store.getState().mains!.keys()], ['w1']);
  store.dispose();
});

test('一次性默认选中：手机、未登记、已处理、无设备键、服务端已记录时都不打开', async () => {
  const opened: unknown[] = [];
  let already = false;
  const store = { markExplorerDefault: async () => already };
  const client = { openPanel: (id: string, options: unknown) => void opened.push([id, options]) };
  const defaulter = createExplorerDefaulter(client, store, () => 'dev-0123456789');

  assert.equal(await defaulter.maybeOpen({ workspaceId: 'w1', compact: true, registered: true }), false);
  assert.equal(await defaulter.maybeOpen({ workspaceId: 'w1', compact: false, registered: false }), false);
  assert.equal(opened.length, 0);
  assert.equal(await defaulter.maybeOpen({ workspaceId: 'w1', compact: false, registered: true }), true);
  assert.deepEqual(opened, [['task-overview', { workspaceId: 'w1', location: 'explorer' }]]);
  assert.equal(await defaulter.maybeOpen({ workspaceId: 'w1', compact: false, registered: true }), false, '同一客户端只做一次');

  already = true;
  assert.equal(await defaulter.maybeOpen({ workspaceId: 'w2', compact: false, registered: true }), false, '服务端已记录');
  const noKey = createExplorerDefaulter(client, store, () => null);
  already = false;
  assert.equal(await noKey.maybeOpen({ workspaceId: 'w3', compact: false, registered: true }), false, '没有设备键时不打开');
  const failing = createExplorerDefaulter(client, { markExplorerDefault: async () => { throw new Error('离线'); } }, () => 'dev-0123456789');
  assert.equal(await failing.maybeOpen({ workspaceId: 'w4', compact: false, registered: true }), false, '服务端失败时不打开');
  assert.equal(opened.length, 1);
});

test('夹具视图覆盖界面需要的各种状态', () => {
  const view = sceneView();
  assert.equal(view.status, 'ok');
  assert.ok(view.graph.layers.length >= 4);
  assert.ok(view.graph.free.length >= 3);
  assert.ok(view.graph.waitEdges.length >= 2);
  assert.ok(view.tickets.some(node => node.gold));
  assert.ok(view.attention.badge >= 1);
  assert.ok(view.sessions.some(card => card.lifecycle === 'replaced'));
  assert.ok(view.sessions.some(card => card.loop?.level === 'suspect'));
  assert.ok(view.sessions.some(card => card.context.level === 'near'));
  assert.ok(view.sessions.some(card => card.now?.guessed));
  assert.ok(view.unlinked.length >= 1);
});

test('标题栏按钮：先收到 no-main 被移除，之后变成 not-registered 或 ok 时重新注册；只有 ok 显示数字', () => {
  const listeners = new Set<() => void>();
  let state: TaskOverviewState = { mains: new Map([['w1', { workspaceId: 'w1', agentId: 'm1', need: '2643' }]]), mainsError: null, views: new Map() };
  const retained: string[] = [];
  const released: string[] = [];
  const store = {
    getState: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => void listeners.delete(listener); },
    retain: (workspaceId: string) => { retained.push(workspaceId); return () => void released.push(workspaceId); },
  };
  const setView = (view: ReturnType<typeof sceneView> | null) => {
    state = { ...state, views: view ? new Map([['w1', { view, error: null }]]) : new Map() };
    for (const listener of listeners) listener();
  };
  const log: string[] = [];
  const client = {
    addHeaderButton: (entry: { workspaceId: string; button: { label?: string } }) => {
      log.push(`add ${entry.workspaceId} ${entry.button.label}`);
      return { update: (patch: { label?: string }) => void log.push(`update ${patch.label}`), remove: () => void log.push('remove') };
    },
    openPanel: () => {},
  };
  const empty = (status: 'no-main' | 'not-registered') => emptyTaskOverviewView({ workspaceId: 'w1', status, message: status, nowMs: 0 });
  const stop = syncHeaderButtons(client as never, store, 'Network');
  assert.deepEqual(retained, ['w1'], '主会话工作区立即订阅视图');
  assert.deepEqual(log, [], '第一份视图到达前不注册');
  setView(empty('no-main'));
  assert.deepEqual(log, []);
  setView(empty('not-registered'));
  assert.deepEqual(log, ['add w1 任务概览'], '变成 not-registered 后注册，不显示数字');
  setView(empty('no-main'));
  assert.deepEqual(log.slice(1), ['remove']);
  assert.deepEqual(released, [], '移除按钮后仍保持订阅，才能发现之后的变化');
  const view = sceneView();
  setView(view);
  assert.deepEqual(log.slice(2), [`add w1 任务概览 · ${view.attention.badge}`], '登记后重新注册并显示数字');
  setView({ ...view, attention: { ...view.attention, badge: 0 } });
  assert.deepEqual(log.slice(3), ['update 任务概览']);
  state = { ...state, mains: new Map() };
  for (const listener of listeners) listener();
  assert.deepEqual(log.slice(4), ['remove']);
  assert.deepEqual(released, ['w1'], '不再是主会话工作区时释放订阅');
  stop();
});

test('打开链接：只打开 https 链接', () => {
  const opened: string[] = [];
  const open = (url: string) => opened.push(url);
  assert.equal(openHttpsUrl('https://github.com/o/r/pull/1', open), true);
  assert.equal(openHttpsUrl('http://github.com/o/r/pull/1', open), false);
  assert.equal(openHttpsUrl('javascript:alert(1)', open), false);
  assert.equal(openHttpsUrl('file:///tmp/x', open), false);
  assert.equal(openHttpsUrl(null, open), false);
  assert.deepEqual(opened, ['https://github.com/o/r/pull/1']);
});

test('打开会话：同主机直接跳；其他主机要支持 focusHost，不支持时给出提示；没有 navigation 时隐藏', () => {
  const navigation = (supportsFocusHost?: boolean) => ({ openAgent: () => {}, openWorkspace: () => {}, ...(supportsFocusHost === undefined ? {} : { supportsFocusHost }) });
  assert.deepEqual(openAgentPlan(undefined, 'a1', 'srv_mini', 'srv_mini'), { kind: 'none' });
  assert.deepEqual(openAgentPlan(navigation(), 'a1', 'srv_mini', 'srv_mini'), { kind: 'open', input: { agentId: 'a1', serverId: 'srv_mini' } });
  assert.deepEqual(openAgentPlan(navigation(true), 'a1', 'srv_book', 'srv_mini'), { kind: 'open', input: { agentId: 'a1', serverId: 'srv_book', focusHost: true } });
  assert.deepEqual(openAgentPlan(navigation(false), 'a1', 'srv_book', 'srv_mini'), { kind: 'cross-host-unsupported' });
  assert.deepEqual(openAgentPlan(navigation(), 'a1', 'srv_book', null), { kind: 'cross-host-unsupported' }, '不知道本机时按跨主机处理');
});

test('上下文未知的文案区分 Provider 不报告和暂时没有数据', () => {
  assert.match(contextUnknownText('not-reported'), /Provider 不报告用量/);
  assert.match(contextUnknownText('no-data'), /本轮结束后才有用量数据/);
  assert.doesNotMatch(contextUnknownText('no-data'), /不报告/);
  assert.doesNotMatch(contextUnknownText(undefined), /不报告/, '旧插件没有原因时不下结论');
});

test('兜圈子作为次要标记：状态牌已是兜圈子时不重复', () => {
  const loop = { level: 'suspect' as const, problem: 'x', source: 'signal' as const };
  assert.equal(secondaryLoopLabel({ label: '在等你', loop }), '疑似兜圈子');
  assert.equal(secondaryLoopLabel({ label: '疑似兜圈子', loop }), null);
  assert.equal(secondaryLoopLabel({ label: '进行中', loop: null }), null);
  assert.equal(secondaryLoopLabel({ label: '在等你', loop: { ...loop, level: 'looping' } }), '兜圈子');
});
