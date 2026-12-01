import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GetInputSchema,
  RegisterInputSchema,
  TASK_OVERVIEW_DEFAULTS,
  UpdateInputSchema,
  type PrFacts,
  type TaskOverviewNeedFile,
  type TaskOverviewSessionFacts,
} from '../shared/task-overview.ts';
import { decideInjection, checkCaller } from '../server/modules/task-overview-registry/access.ts';
import { NeedStore, NeedFileCorruptError } from '../server/modules/task-overview-registry/store.ts';
import { RegistryService, closedAtFor, explorerDefaultKey, type RegistryPorts, type SessionInfo } from '../server/modules/task-overview-registry/service.ts';
import { FactsCollector, type CollectPort } from '../server/modules/task-overview-registry/collect.ts';
import { factsFromSnapshot, type SnapshotLike } from '../server/modules/task-overview-registry/fallback.ts';
import { PrTracker, prFactsFrom, prTarget } from '../server/modules/task-overview-registry/pr.ts';
import { TASK_OVERVIEW_SECTION_DEFAULT, TaskOverviewSectionSchema } from '../server/modules/task-overview-registry/config.ts';
import { taskOverviewRegistryModule, untilAborted } from '../server/modules/task-overview-registry/index.ts';
import { parseRpcArgs } from '../scripts/rpc-lib.ts';
import { DeadlineError } from '../server/core/hosts.ts';

const T0 = Date.parse('2026-12-01T08:00:00.000Z');
const WS = 'ws-main';
const SELF = 'srv-self';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'task-overview-registry-'));
}

function snapshot(id: string, overrides: Partial<SnapshotLike> = {}): SnapshotLike {
  return {
    id, title: `会话${id}`, provider: 'claude', model: 'opus', labels: {}, workspaceId: 'ws-child', status: 'idle',
    archivedAt: null, createdAt: '2026-12-01T07:00:00.000Z', updatedAt: '2026-12-01T07:50:00.000Z', ...overrides,
  } as SnapshotLike;
}

function fact(id: string, overrides: Partial<SnapshotLike> = {}): TaskOverviewSessionFacts {
  return factsFromSnapshot(snapshot(id, overrides), SELF, new Date(T0).toISOString());
}

const mainCaller = (labels: Record<string, string> = { role: 'main', need: '2643' }): SessionInfo => ({ agentId: 'main-1', workspaceId: WS, title: '主会话', labels });

function harness(options: { facts?: TaskOverviewSessionFacts[]; pinned?: string[]; prs?: Map<string, PrFacts>; mainWorkspaces?: string[] | Error } = {}) {
  const dir = tempDir();
  const store = new NeedStore(join(dir, 'task-overview', 'needs'));
  let now = T0;
  const sent: { agentId: string; text: string }[] = [];
  const logs: string[] = [];
  const forgotten: string[] = [];
  const state = { facts: options.facts ?? [], workspaceTitle: '2643【开发中】任务概览' as string | null, collects: 0 };
  const sessions = new Map<string, SessionInfo>([['main-1', mainCaller()]]);
  const ports: RegistryPorts = {
    now: () => now,
    selfHostId: async () => SELF,
    readRoles: async () => ({ pinned: new Set(options.pinned ?? [WS]), archived: new Set() }),
    hasMainSession: async workspaceId => {
      if (options.mainWorkspaces instanceof Error) throw options.mainWorkspaces;
      return (options.mainWorkspaces ?? []).includes(workspaceId);
    },
    workspaceTitle: async () => state.workspaceTitle,
    readSession: async id => sessions.get(id) ?? null,
    collect: async () => { state.collects += 1; return { facts: state.facts, hosts: [{ hostId: SELF, name: '本机', state: 'ok', error: null, collectedAt: new Date(now).toISOString() }], notes: new Map() }; },
    prs: () => options.prs ?? new Map(),
    sendMessage: async (agentId, text) => { sent.push({ agentId, text }); },
    log: line => { logs.push(line); },
    forgetNeed: need => { forgotten.push(need); },
  };
  const service = new RegistryService(store, ports, TASK_OVERVIEW_DEFAULTS, { retentionDays: 14 });
  return {
    dir, store, service, state, sent, logs, sessions, forgotten,
    advance: (ms: number) => { now += ms; },
    file: (need = '2643') => JSON.parse(readFileSync(join(store.directory, `${need}.json`), 'utf8')) as TaskOverviewNeedFile,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const register = (input: unknown) => RegisterInputSchema.parse(input);
const update = (input: unknown) => UpdateInputSchema.parse(input);
const TWO_TICKETS = register({
  title: '任务概览',
  tickets: [
    { key: 't1', title: '契约', issueUrl: 'https://github.com/o/r/issues/11' },
    { key: 't2', title: '登记', dependsOn: ['t1'] },
  ],
});

// ---------------------------------------------------------------------------
// 注入条件
// ---------------------------------------------------------------------------

test('注入条件：role=main 注入；置顶工作区主会话注入；子会话、总协调、未置顶会话不注入', async () => {
  const roles = { pinned: new Set([WS]), archived: new Set<string>() };
  const deps = (parent: { workspaceId: string; archivedAt: string | null } | null = null) => ({
    readRoles: async () => roles,
    fetchAgent: async () => parent,
  });
  const session = (labels: Record<string, string>, workspaceId: string | null = WS, title: string | null = '会话') => ({ agentId: 'a1', workspaceId, title, labels });

  assert.equal(await decideInjection(session({ role: 'main', need: '2643' }, 'ws-other'), deps()), true, 'role=main 不看工作区');
  assert.equal(await decideInjection(session({}), deps()), true, '置顶工作区里没有父会话的会话是主会话');
  assert.equal(await decideInjection(session({ 'paseo.parent-agent-id': 'p1' }), deps({ workspaceId: WS, archivedAt: null })), false, '与父会话同在置顶工作区的是子会话');
  assert.equal(await decideInjection(session({ 'paseo.parent-agent-id': 'p1' }), deps({ workspaceId: WS, archivedAt: '2026-11-30T00:00:00Z' })), true, '父会话已归档（接班）时按主会话');
  assert.equal(await decideInjection(session({}, 'ws-other'), deps()), false, '未置顶工作区');
  assert.equal(await decideInjection(session({ role: 'chief-of-staff' }), deps()), false, '总协调标签');
  assert.equal(await decideInjection(session({}, WS, '【DSH issue 整理与派发】巡检'), deps()), false, '总协调标题');
  assert.equal(await decideInjection(session({}), { readRoles: async () => { throw new Error('缺文件'); }, fetchAgent: async () => null }), false, '置顶状态读不到时不注入');
});

test('执行检查：写工具要求 role=main，需求键取 need，没有时取 issue', () => {
  assert.deepEqual(checkCaller({ title: null, labels: { role: 'main', need: '2643' } }, true), { ok: true, need: '2643' });
  assert.deepEqual(checkCaller({ title: null, labels: { role: 'main', issue: '77' } }, true), { ok: true, need: '77' });
  assert.equal(checkCaller({ title: null, labels: { need: '2643' } }, true).ok, false);
  assert.equal(checkCaller({ title: null, labels: { need: '2643' } }, false).ok, true, '读工具不要求 role=main');
  assert.equal(checkCaller({ title: null, labels: { role: 'main' } }, true).ok, false);
  assert.equal(checkCaller(null, false).ok, false);
});

function fakeModuleContext(dir: string, agents: Record<string, SnapshotLike>) {
  const handlers = new Map<string, (input: unknown, context?: unknown) => Promise<unknown>>();
  const hooks = new Map<string, (event: { request: Record<string, unknown> }) => Promise<Record<string, unknown>>>();
  const home = join(dir, 'home');
  mkdirSync(join(home, 'projects'), { recursive: true });
  writeFileSync(join(home, 'projects', 'workspaces.json'), JSON.stringify([{ workspaceId: WS, pinnedAt: '2026-11-01T00:00:00Z' }]));
  const client = {
    fetchAgents: async (options: { filter?: { labels?: Record<string, string> } }) => ({
      entries: Object.values(agents).filter(agent => Object.entries(options.filter?.labels ?? {}).every(([key, value]) => agent.labels?.[key] === value)).map(agent => ({ agent })),
      pageInfo: { hasMore: false, nextCursor: null },
    }),
    fetchAgent: async (id: string) => (agents[id] ? { agent: agents[id] } : null),
    fetchWorkspaces: async () => ({ entries: [{ id: WS, name: '2643【开发中】任务概览' }], pageInfo: { hasMore: false } }),
    sendAgentMessage: async () => ({}),
  };
  const context = {
    id: 'taskOverview.registry',
    server: {
      handle(contract: { name: string }, fn: (input: unknown, context?: unknown) => Promise<unknown>) { handlers.set(contract.name, fn); },
      addHook(name: string, fn: never) { hooks.set(name, fn); return () => { hooks.delete(name); }; },
    },
    services: {
      home,
      daemon: { ready: async () => ({ client }) },
      main: {
        taskOverviewSessions: null,
        isModuleRunning: () => false,
        readyHosts: async () => ({
          selfHost: async () => ({ id: SELF, name: '本机', online: true }),
          hosts: async () => [{ id: SELF, name: '本机', online: true }],
          invokePlugin: async () => { throw new Error('不应调用另一台主机'); },
          withHost: async () => { throw new Error('不应调用另一台主机'); },
        }),
      },
    },
    config: TASK_OVERVIEW_SECTION_DEFAULT,
    machine: { path: join(dir, 'machine.json'), modules: {} },
    stateDirectory: join(dir, 'state'),
    baseDirectory: join(dir, 'state'),
    fail: () => {},
  };
  return { context, handlers, hooks };
}

test('模块：agent.open.before 按条件注入三个工具，不重复注入；执行时重读标签并拒绝', async () => {
  const dir = tempDir();
  const agents: Record<string, SnapshotLike> = { 'main-1': snapshot('main-1', { workspaceId: WS, labels: { role: 'main', need: '2643' } }) };
  const { context, handlers, hooks } = fakeModuleContext(dir, agents);
  const cleanup = await taskOverviewRegistryModule.register(context as never);
  try {
    for (const name of ['task-overview.view', 'task-overview.watch', 'task-overview.events', 'task-overview.mark-explorer-default', 'task-overview.request-link']) assert.ok(handlers.has(name), name);
    assert.ok(!handlers.has('task-overview.session-facts'), '会话事实 RPC 属于工单 2 的模块');
    const open = hooks.get('agent.open.before')!;
    const history = { purpose: 'history', agentId: 'main-1', workspaceId: WS, title: null, labels: { role: 'main' }, tools: [] };
    assert.equal(await open({ request: history }), history);
    const base = { purpose: 'interactive', agentId: 'main-1', workspaceId: WS, title: '主会话', labels: { role: 'main', need: '2643' }, tools: [] as { name: string; execute: Function }[] };
    const opened = await open({ request: base }) as typeof base;
    assert.deepEqual(opened.tools.map(tool => tool.name), ['task_overview_register', 'task_overview_update', 'task_overview_get']);
    assert.equal((await open({ request: opened }) as typeof base).tools.length, 3, '不重复注入');
    const other = await open({ request: { ...base, agentId: 'x', workspaceId: 'ws-other', labels: { need: '2643' } } }) as typeof base;
    assert.equal(other.tools.length, 0, '未置顶且没有 role=main 的会话不注入');

    const registerTool = opened.tools[0]!;
    const toolContext = (labels: Record<string, string>) => ({
      agent: { id: 'main-1' },
      signal: new AbortController().signal,
      paseo: { agents: { ref: () => ({ refresh: async () => ({ agent: { ...agents['main-1'], labels } }) }) } },
    });
    // 打开时带 role=main，执行前标签被改掉：拒绝，不写文件。
    const denied = await registerTool.execute(RegisterInputSchema.parse({ title: '任务概览', tickets: [] }), toolContext({ need: '2643' })) as { text: string; isError?: boolean };
    assert.equal(denied.isError, true);
    assert.match(denied.text, /role=main/);
    assert.equal(existsSync(join(dir, 'state', 'task-overview', 'needs', '2643.json')), false);
    // 标签齐全：写到标签里的需求。
    const ok = await registerTool.execute(RegisterInputSchema.parse({ title: '任务概览', tickets: [{ key: 't1', title: '契约' }] }), toolContext({ role: 'main', need: '2643' })) as { text: string; isError?: boolean };
    assert.equal(ok.isError, undefined, ok.text);
    assert.match(ok.text, /版本 1，工单 1 项/);
    assert.ok(existsSync(join(dir, 'state', 'task-overview', 'needs', '2643.json')));
    const view = await handlers.get('task-overview.view')!({ workspaceId: WS }) as { status: string; need: { key: string }; stages: { current: string } };
    assert.equal(view.status, 'ok');
    assert.equal(view.need.key, '2643');
    assert.equal(view.stages.current, '开发中');
  } finally {
    await (cleanup as () => Promise<void>)();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 登记、去重、版本、损坏、事件
// ---------------------------------------------------------------------------

test('登记拓扑：文件 0600、目录 0700；依赖成环或引用不存在时整批拒绝且不写盘', async () => {
  const h = harness();
  try {
    const cycle = await h.service.register(mainCaller(), register({
      title: '任务概览',
      tickets: [{ key: 'a', title: '甲', dependsOn: ['b'] }, { key: 'b', title: '乙', dependsOn: ['a'] }],
    }));
    assert.equal(cycle.isError, true);
    assert.match(cycle.text, /依赖成环.*「甲」|依赖成环.*「乙」/);
    assert.equal(existsSync(join(h.store.directory, '2643.json')), false);

    const unknown = await h.service.register(mainCaller(), register({ title: '任务概览', tickets: [{ key: 'a', title: '甲', dependsOn: ['zz'] }] }));
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /不存在的工单键 zz/);

    const ok = await h.service.register(mainCaller(), TWO_TICKETS);
    assert.equal(ok.isError, undefined, ok.text);
    assert.match(ok.text, /依赖 1 条/);
    assert.equal(statSync(join(h.store.directory, '2643.json')).mode & 0o777, 0o600);
    assert.equal(statSync(h.store.directory).mode & 0o777, 0o700);
    const file = h.file();
    assert.equal(file.revision, 1);
    assert.equal(file.workspaceId, WS);
    assert.equal(file.mainAgentId, 'main-1');
    assert.equal(file.hostId, SELF);
    assert.equal(file.events.filter(event => event.kind === 'topology.registered').length, 1);

    // 已登记后追加一个成环的依赖：拒绝，版本不变。
    const later = await h.service.register(mainCaller(), register({ title: '任务概览', tickets: [{ key: 't1', title: '契约', dependsOn: ['t2'] }] }));
    assert.equal(later.isError, true);
    assert.equal(h.file().revision, 1);
  } finally { h.cleanup(); }
});

test('登记拓扑：removeMissing 保留仍有活动会话关联的工单', async () => {
  const h = harness();
  try {
    await h.service.register(mainCaller(), register({ title: '任务概览', tickets: [{ key: 't1', title: '契约' }, { key: 't2', title: '登记', sessions: ['c2'] }, { key: 't3', title: '界面' }] }));
    h.state.facts = [fact('c2', { status: 'running', labels: { need: '2643' } })];
    const result = await h.service.register(mainCaller(), register({ title: '任务概览', tickets: [{ key: 't1', title: '契约' }], removeMissing: true, baseRevision: 1 }));
    assert.equal(result.isError, undefined, result.text);
    assert.match(result.text, /删除 1/);
    assert.match(result.text, /未删除：t2/);
    assert.deepEqual(Object.keys(h.file().tickets).sort(), ['t1', 't2']);
  } finally { h.cleanup(); }
});

test('登记状态：opId 去重，重复调用返回上次结果且不加版本', async () => {
  const h = harness();
  try {
    await h.service.register(mainCaller(), TWO_TICKETS);
    const input = update({ opId: 'op-1', changes: [{ op: 'ticket.state', ticket: 't1', state: 'blocked', blockedNeeds: '批准生产部署' }] });
    const first = await h.service.update(mainCaller(), input);
    assert.equal(first.text, '已登记 1 项变化，当前版本 2');
    const second = await h.service.update(mainCaller(), input);
    assert.match(second.text, /已处理过.*当前版本 2/);
    const file = h.file();
    assert.equal(file.revision, 2);
    assert.equal(file.recentOps.length, 1);
    assert.equal(file.tickets.t1!.registered!.state, 'blocked');
    assert.equal(file.tickets.t1!.registered!.by, 'main-1');
  } finally { h.cleanup(); }
});

test('登记状态：baseRevision 不一致时拒绝并返回当前版本；工单键不存在时整批拒绝', async () => {
  const h = harness();
  try {
    await h.service.register(mainCaller(), TWO_TICKETS);
    const conflict = await h.service.update(mainCaller(), update({ baseRevision: 0, changes: [{ op: 'ticket.state', ticket: 't1', state: 'done' }] }));
    assert.equal(conflict.isError, true);
    assert.match(conflict.text, /版本冲突.*当前版本是 1/);
    const missing = await h.service.update(mainCaller(), update({ changes: [{ op: 'ticket.state', ticket: 't1', state: 'done' }, { op: 'ticket.link', ticket: 'nope', sessionId: 'c1' }] }));
    assert.equal(missing.isError, true);
    assert.match(missing.text, /nope 不存在/);
    assert.equal(h.file().revision, 1);
    assert.equal(h.file().tickets.t1!.registered, null);
    const notRegistered = await h.service.update({ ...mainCaller(), labels: { role: 'main', need: '9' } }, update({ changes: [{ op: 'ticket.state', ticket: 't1', state: 'done' }] }));
    assert.match(notRegistered.text, /还没有登记/);
  } finally { h.cleanup(); }
});

test('需求文件损坏：报错、保留原文件、停写这个需求；其他需求不受影响；修好后恢复', async () => {
  const h = harness();
  try {
    await h.service.register(mainCaller(), TWO_TICKETS);
    const path = join(h.store.directory, '2643.json');
    writeFileSync(path, '{ 损坏');
    const result = await h.service.update(mainCaller(), update({ changes: [{ op: 'ticket.state', ticket: 't1', state: 'done' }] }));
    assert.equal(result.isError, true);
    assert.match(result.text, /损坏.*原文件保留/);
    assert.equal(readFileSync(path, 'utf8'), '{ 损坏');
    await assert.rejects(h.store.read('2643'), NeedFileCorruptError);
    const view = await h.service.view(WS);
    assert.equal(view.status, 'error');
    assert.match(view.message!, /损坏/);
    await assert.rejects(h.service.markExplorerDefault(WS, 'device-1'), NeedFileCorruptError);
    assert.equal(readFileSync(path, 'utf8'), '{ 损坏');

    const other = await h.service.register({ ...mainCaller({ role: 'main', need: '77' }), workspaceId: 'ws-77' }, TWO_TICKETS);
    assert.equal(other.isError, undefined, other.text);

    // 人工修好文件后恢复写入。
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(join(h.store.directory, '77.json'), 'utf8')), need: '2643', workspaceId: WS }));
    const fixed = await h.service.update(mainCaller(), update({ changes: [{ op: 'ticket.state', ticket: 't1', state: 'done' }] }));
    assert.equal(fixed.isError, undefined, fixed.text);
  } finally { h.cleanup(); }
});

test('事件：登记拓扑、验收、退回由工具写入；工单状态变化由视图比较写入且不改版本', async () => {
  const h = harness({ facts: [] });
  try {
    await h.service.register(mainCaller(), TWO_TICKETS);
    const first = await h.service.view(WS);
    assert.equal(first.status, 'ok');
    assert.equal(first.tickets.find(node => node.key === 't1')!.status, 'todo');
    assert.equal(h.file().lastStage, '开发中', '视图推导记下 lastStage');

    // 子会话按 issue 标签关联到 t1 并开始运行。
    h.state.facts = [fact('c1', { status: 'running', labels: { need: '2643', issue: '11', role: 'module' } })];
    h.advance(60_000);
    const second = await h.service.view(WS);
    assert.equal(second.tickets.find(node => node.key === 't1')!.status, 'doing');
    let file = h.file();
    assert.ok(file.events.some(event => event.kind === 'ticket.state' && event.ticket === 't1'), JSON.stringify(file.events));
    assert.ok(file.events.some(event => event.kind === 'session.started'));
    assert.equal(file.revision, 1, '插件推导的事件不改版本');

    await h.service.update(mainCaller(), update({ changes: [
      { op: 'acceptance', ticket: 't1', round: 1, result: 'returned', reason: '按钮不对' },
      { op: 'rework', from: '验证中', to: '开发中', note: '验收退回' },
    ] }));
    file = h.file();
    assert.ok(file.events.some(event => event.kind === 'acceptance' && event.by === 'main-1'));
    assert.ok(file.events.some(event => event.kind === 'rework'));

    h.state.workspaceTitle = '2643【暂停】任务概览';
    h.advance(60_000);
    const paused = await h.service.view(WS);
    assert.equal(paused.stages.paused, true);
    assert.equal(h.file().lastStage, '开发中', '暂停时保持上一个阶段');

    const events = await h.service.events('2643', undefined);
    assert.equal(events.found, true);
    assert.ok(events.events.length >= 4);
    assert.deepEqual(await h.service.events('9', undefined), { need: '9', events: [], found: false });
  } finally { h.cleanup(); }
});

test('读取工具：返回压缩 Markdown，含卡点、上下文和事件', async () => {
  const h = harness({ facts: [fact('c1', { status: 'running', labels: { need: '2643', issue: '11' }, lastUsage: { contextWindowUsedTokens: 120_000, contextWindowMaxTokens: 200_000 } })] });
  try {
    await h.service.register(mainCaller(), TWO_TICKETS);
    await h.service.update(mainCaller(), update({ changes: [{ op: 'ticket.state', ticket: 't2', state: 'blocked', blockedNeeds: '确认方案' }] }));
    const reply = await h.service.get(mainCaller({ need: '2643' }), GetInputSchema.parse({ include: ['sessions', 'context', 'events'] }));
    assert.equal(reply.isError, undefined, reply.text);
    assert.match(reply.text, /# 2643 任务概览（版本 2）/);
    assert.match(reply.text, /需要你：确认方案/);
    assert.match(reply.text, /上下文 120k\/200k 来源:provider/);
    assert.match(reply.text, /## 事件/);
  } finally { h.cleanup(); }
});

test('界面 RPC：自动选中每设备只做一次；补关联只给主会话发消息；未登记工作区区分有无主会话', async () => {
  const h = harness();
  try {
    assert.deepEqual(await h.service.markExplorerDefault(WS, 'dev-1'), { already: true }, '没有登记时不自动打开');
    await h.service.register(mainCaller(), TWO_TICKETS);
    assert.deepEqual(await h.service.markExplorerDefault(WS, 'dev-1'), { already: false });
    assert.deepEqual(await h.service.markExplorerDefault(WS, 'dev-1'), { already: true });
    assert.deepEqual(await h.service.markExplorerDefault(WS, 'dev-2'), { already: false });
    assert.equal(h.file().revision, 1, '界面记录不改版本');

    const before = JSON.stringify(h.file().tickets);
    const sent = await h.service.requestLink(WS, 'c9', 't2');
    assert.deepEqual(sent, { sent: true, reason: null });
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0]!.agentId, 'main-1');
    assert.match(h.sent[0]!.text, /ticket\.link.*「登记」/);
    assert.equal(JSON.stringify(h.file().tickets), before, '不直接改数据');
    assert.equal((await h.service.requestLink(WS, 'c9', 'nope')).sent, false);

    assert.equal((await h.service.view('ws-pinned-new')).status, 'no-main');
    const pinned = harness({ pinned: ['ws-x'] });
    try { assert.equal((await pinned.service.view('ws-x')).status, 'not-registered'); }
    finally { pinned.cleanup(); }
  } finally { h.cleanup(); }
});

test('未登记的工作区：有 role=main 会话或已置顶都返回 not-registered，两者都没有才返回 no-main', async () => {
  const h = harness({ pinned: ['ws-pinned'], mainWorkspaces: ['ws-labelled'] });
  try {
    assert.equal((await h.service.view('ws-labelled')).status, 'not-registered', '没有置顶、但有 role=main 会话');
    assert.equal((await h.service.view('ws-pinned')).status, 'not-registered', '置顶、没有 role=main 会话');
    const none = await h.service.view('ws-none');
    assert.equal(none.status, 'no-main');
    assert.equal(none.message, '这个工作区没有主会话');
    assert.deepEqual(await h.service.markExplorerDefault('ws-labelled', 'dev-1'), { already: true }, '没有登记需求时不自动打开');
  } finally { h.cleanup(); }
  const broken = harness({ pinned: [], mainWorkspaces: new Error('守护进程断开') });
  try {
    const view = await broken.service.view('ws-any');
    assert.equal(view.status, 'error', '读不到会话时报错，不按没有主会话处理');
    assert.match(view.message ?? '', /守护进程断开/);
  } finally { broken.cleanup(); }
});

test('订阅：开始时先推完整视图，之后只在变化时推', async () => {
  const h = harness();
  try {
    await h.service.register(mainCaller(), TWO_TICKETS);
    const pushed: string[] = [];
    const controller = new AbortController();
    await h.service.watch(WS, view => { pushed.push(view.tickets.map(node => node.status).join(',')); }, controller.signal);
    assert.deepEqual(pushed, ['todo,todo']);
    h.advance(10_000);
    await h.service.refreshWorkspace(WS);
    assert.equal(pushed.length, 1, '没有变化不推');
    await h.service.update(mainCaller(), update({ changes: [{ op: 'ticket.state', ticket: 't1', state: 'done' }] }));
    await h.service.refreshWorkspace(WS);
    assert.equal(pushed.at(-1), 'done,todo');
    controller.abort();
    assert.deepEqual(h.service.watchedWorkspaces(), []);
  } finally { h.cleanup(); }
});

test('停止后不再写盘', async () => {
  const h = harness();
  try {
    await h.service.register(mainCaller(), TWO_TICKETS);
    await h.service.stop();
    const result = await h.service.update(mainCaller(), update({ changes: [{ op: 'ticket.state', ticket: 't1', state: 'done' }] }));
    assert.equal(result.isError, true);
    assert.match(result.text, /插件已停止/);
    assert.equal(h.file().revision, 1);
  } finally { h.cleanup(); }
});

test('同一需求的写入串行：并发两次更新都生效，版本连续', async () => {
  const h = harness();
  try {
    await h.service.register(mainCaller(), TWO_TICKETS);
    const [a, b] = await Promise.all([
      h.service.update(mainCaller(), update({ changes: [{ op: 'ticket.link', ticket: 't1', sessionId: 'c1' }] })),
      h.service.update(mainCaller(), update({ changes: [{ op: 'ticket.link', ticket: 't1', sessionId: 'c2' }] })),
    ]);
    assert.ok(!a.isError && !b.isError);
    assert.equal(h.file().revision, 3);
    assert.deepEqual(h.file().tickets.t1!.sessions.sort(), ['c1', 'c2']);
  } finally { h.cleanup(); }
});

// ---------------------------------------------------------------------------
// 会话事实汇总（工单 2 的服务与降级）
// ---------------------------------------------------------------------------

function needFile(): TaskOverviewNeedFile {
  return {
    version: 1, need: '2643', revision: 1, createdAt: '2026-12-01T07:00:00Z', updatedAt: '2026-12-01T07:00:00Z', title: '任务概览',
    hostId: SELF, workspaceId: WS, mainAgentId: 'main-1', lastStage: null, repoStages: {}, rework: [], loopMarks: {}, alerts: {}, recentOps: [], events: [], explorerDefaults: {}, closedAt: null,
    tickets: { t1: { key: 't1', title: '契约', dependsOn: [], sessions: ['remote-1'], unlinked: [], order: 0, registered: null, acceptance: [], handoffs: [] } },
  };
}

function collectPort(overrides: Partial<CollectPort>): CollectPort {
  return {
    selfHost: async () => ({ id: SELF, name: '本机', online: true }),
    hosts: async () => [{ id: SELF, name: '本机', online: true }, { id: 'srv-b', name: '另一台', online: true }],
    localService: () => null,
    localAgents: async () => [snapshot('main-1', { workspaceId: WS, labels: { role: 'main', need: '2643' } })],
    remoteFacts: async () => ({ hostId: 'srv-b', collectedAt: new Date(T0).toISOString(), sessions: [{ ...fact('remote-1'), hostId: 'srv-b', todo: { items: [{ text: '写测试', status: 'in_progress' }], at: '2026-12-01T07:59:00Z', hasProgressState: true } }], missing: [] }),
    remoteAgents: async () => [snapshot('remote-1', { status: 'running' })],
    isTimeout: error => error instanceof DeadlineError,
    now: () => T0,
    ...overrides,
  };
}

test('汇总：本机用工单 2 的服务并带 need；对方用主机间 RPC；本机模块未运行时降级并标部分数据', async () => {
  const calls: unknown[] = [];
  const remoteCalls: unknown[] = [];
  const withService = new FactsCollector(collectPort({
    localService: () => ({ facts: async query => { calls.push(query); return { hostId: SELF, collectedAt: new Date(T0).toISOString(), sessions: [fact('main-1')], missing: ['remote-1'] }; } }),
    remoteFacts: async (hostId, agentIds, need) => { remoteCalls.push({ hostId, agentIds, need }); return collectPort({}).remoteFacts(hostId, agentIds, need); },
  }));
  const result = await withService.collect(needFile());
  assert.deepEqual(calls, [{ agentIds: ['main-1', 'remote-1'], need: '2643' }]);
  assert.deepEqual(remoteCalls, [{ hostId: 'srv-b', agentIds: ['remote-1'], need: '2643' }]);
  assert.deepEqual(result.hosts.map(host => host.state), ['ok', 'ok']);
  assert.equal(result.facts.find(item => item.agentId === 'remote-1')!.todo!.items.length, 1);

  const fallback = await new FactsCollector(collectPort({})).collect(needFile());
  assert.equal(fallback.hosts[0]!.state, 'partial');
  assert.match(fallback.notes.get(SELF)!, /未运行/);
  assert.equal(fallback.facts.find(item => item.agentId === 'main-1')!.todo, null);
});

test('汇总：对方没有 RPC 时标 old-plugin 用快照；超时用上次缓存标 partial；离线标 offline', async () => {
  let mode: 'ok' | 'missing' | 'timeout' = 'ok';
  const collector = new FactsCollector(collectPort({
    remoteFacts: async (hostId, agentIds, need) => {
      if (mode === 'missing') throw new Error('Plugin github-subscriptions does not contribute RPC task-overview.session-facts');
      if (mode === 'timeout') throw new DeadlineError('来源主机响应超时');
      return collectPort({}).remoteFacts(hostId, agentIds, need);
    },
  }));
  await collector.collect(needFile());
  mode = 'timeout';
  const timeout = await collector.collect(needFile());
  assert.equal(timeout.hosts[1]!.state, 'partial');
  assert.equal(timeout.facts.find(item => item.agentId === 'remote-1')!.todo!.items[0]!.text, '写测试', '超时沿用缓存');
  mode = 'missing';
  const old = await collector.collect(needFile());
  assert.equal(old.hosts[1]!.state, 'old-plugin');
  assert.equal(old.facts.find(item => item.agentId === 'remote-1')!.status, 'running');
  assert.equal(old.facts.find(item => item.agentId === 'remote-1')!.todo, null);

  const offline = await new FactsCollector(collectPort({ hosts: async () => [{ id: SELF, name: '本机', online: true }, { id: 'srv-b', name: '另一台', online: false }] })).collect(needFile());
  assert.equal(offline.hosts[1]!.state, 'offline');
});

// ---------------------------------------------------------------------------
// 合并请求、配置、允许列表
// ---------------------------------------------------------------------------

test('合并请求：状态和检查结论映射；剩余请求数偏低时跳过', async () => {
  const at = '2026-12-01T08:00:00.000Z';
  assert.equal(prTarget('https://github.com/o/r/pull/12'), 'o/r#12');
  assert.equal(prTarget('https://github.com/o/r/issues/12'), null);
  assert.deepEqual(prFactsFrom('u', { state: 'open', draft: true }, { checks: [{}], statuses: [], failed: 0, running: 1 }, at), { url: 'u', state: 'draft', checks: 'pending', reviewDecision: 'none', at });
  assert.equal(prFactsFrom('u', { state: 'closed', merged: true }, { checks: [{}], failed: 0, running: 0 }, at).state, 'merged');
  assert.equal(prFactsFrom('u', { state: 'open' }, { checks: [{}], failed: 1, running: 0 }, at).checks, 'failure');
  assert.equal(prFactsFrom('u', null, { checks: [], statuses: [] }, at).checks, 'none');
  assert.equal(prFactsFrom('u', null, null, at).state, 'unknown');

  let remaining: number | null = 100;
  const reads: string[] = [];
  const tracker = new PrTracker({
    available: () => true,
    remaining: async () => remaining,
    read: async (target, resource) => { reads.push(`${target}:${resource}`); return resource === 'issue' ? { state: 'open' } : { checks: [{}], failed: 0, running: 0 }; },
    now: () => T0,
  }, 500);
  assert.equal(await tracker.refresh(['https://github.com/o/r/pull/12']), 'skipped');
  assert.deepEqual(reads, []);
  remaining = 4000;
  assert.equal(await tracker.refresh(['https://github.com/o/r/pull/12']), 'done');
  assert.deepEqual(reads.sort(), ['o/r#12:checks', 'o/r#12:issue']);
  assert.equal(tracker.snapshot().get('https://github.com/o/r/pull/12')!.checks, 'success');
});

test('machine.json 区块 taskOverview：默认值等于契约阈值，未知字段被拒绝', () => {
  assert.equal(TASK_OVERVIEW_SECTION_DEFAULT.stuckMinutes, TASK_OVERVIEW_DEFAULTS.stuckMinutes);
  assert.equal(TASK_OVERVIEW_SECTION_DEFAULT.smartZoneTokens, TASK_OVERVIEW_DEFAULTS.smartZoneTokens);
  assert.equal(TASK_OVERVIEW_SECTION_DEFAULT.prPollMinutes, 5);
  assert.equal(TASK_OVERVIEW_SECTION_DEFAULT.remoteTimeoutMs, 5000);
  assert.equal(TaskOverviewSectionSchema.safeParse({ unknownField: 1 }).success, false);
  assert.equal(taskOverviewRegistryModule.defaultEnabled, true);
});

test('rpc.ts 允许列表包含只读的 task-overview.events', () => {
  assert.equal(parseRpcArgs(['task-overview.events', '{"need":"2643"}']).method, 'task-overview.events');
  assert.throws(() => parseRpcArgs(['task-overview.view', '{}']));
});

// ---------------------------------------------------------------------------
// 全量审查第一批修复
// ---------------------------------------------------------------------------

test('订阅：已中止的信号不注册订阅者；处理函数等到中止才结束，期间能收到第二次推送', async () => {
  const h = harness();
  try {
    await h.service.register(mainCaller(), TWO_TICKETS);
    const aborted = new AbortController();
    aborted.abort();
    const pushes: unknown[] = [];
    await h.service.watch(WS, view => { pushes.push(view); }, aborted.signal);
    assert.equal(pushes.length, 0);
    assert.deepEqual(h.service.watchedWorkspaces(), []);

    // 模拟模块里的处理函数：watch 后等 signal 中止。
    const controller = new AbortController();
    let finished = false;
    const statuses: string[] = [];
    const handler = (async () => {
      await h.service.watch(WS, view => { statuses.push(view.tickets.map(node => node.status).join(',')); }, controller.signal);
      await untilAborted(controller.signal);
      finished = true;
    })();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(finished, false, '推完第一份视图后处理函数不结束');
    await h.service.update(mainCaller(), update({ changes: [{ op: 'ticket.state', ticket: 't1', state: 'done' }] }));
    await h.service.refreshWorkspace(WS);
    assert.deepEqual(statuses, ['todo,todo', 'done,todo']);
    controller.abort();
    await handler;
    assert.equal(finished, true);
  } finally { h.cleanup(); }
});

test('停止：halt 后后台推导在检查点退出，合并请求读取不再读下一个链接', async () => {
  const h = harness();
  try {
    await h.service.register(mainCaller(), TWO_TICKETS);
    await h.service.register({ ...mainCaller({ role: 'main', need: '77' }), workspaceId: 'ws-77' }, TWO_TICKETS);
    const before = h.state.collects;
    h.service.halt();
    await h.service.refreshAll();
    assert.equal(h.state.collects, before, '停止后不再推导');
    await assert.rejects(h.service.build('2643'), /插件已停止/);

    let reads = 0;
    let tracker: PrTracker;
    tracker = new PrTracker({
      available: () => true,
      remaining: async () => null,
      read: async () => { reads += 1; tracker.stop(); return {}; },
      now: () => T0,
    }, 0);
    assert.equal(await tracker.refresh(['https://github.com/o/r/pull/1', 'https://github.com/o/r/pull/2']), 'skipped');
    assert.equal(reads, 2, '第一个链接的两次读取结束后不再读第二个');
    assert.equal(await tracker.refresh(['https://github.com/o/r/pull/1']), 'skipped');
    assert.equal(reads, 2);
  } finally { h.cleanup(); }
});

test('需求文件读取按修改时间缓存：没变时不重新解析；损坏错误也缓存；修好后恢复', async () => {
  const dir = tempDir();
  try {
    const store = new NeedStore(join(dir, 'needs'));
    const h = harness();
    await h.service.register(mainCaller(), TWO_TICKETS);
    mkdirSync(store.directory, { recursive: true });
    writeFileSync(join(store.directory, '2643.json'), readFileSync(join(h.store.directory, '2643.json')));
    const first = await store.read('2643');
    const second = await store.read('2643');
    assert.ok(first && first === second, '修改时间没变时返回同一个对象，不重新解析');
    writeFileSync(join(store.directory, '2643.json'), '{ 坏');
    const error = await store.read('2643').catch(caught => caught);
    assert.ok(error instanceof NeedFileCorruptError);
    assert.equal(await store.read('2643').catch(caught => caught), error, '损坏错误按修改时间缓存');
    writeFileSync(join(store.directory, '2643.json'), readFileSync(join(h.store.directory, '2643.json')));
    assert.equal((await store.read('2643'))!.need, '2643');
    h.cleanup();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('收尾：工作区阶段为「已完成」时写 closedAt；改回其他阶段时清除；暂停和解析不出时保持', async () => {
  assert.equal(closedAtFor('已完成', null, 'T'), 'T');
  assert.equal(closedAtFor('已完成', 'S', 'T'), 'S');
  assert.equal(closedAtFor('开发中', 'S', 'T'), null);
  assert.equal(closedAtFor('暂停', 'S', 'T'), 'S');
  assert.equal(closedAtFor(null, 'S', 'T'), 'S');
  const h = harness();
  try {
    await h.service.register(mainCaller(), TWO_TICKETS);
    h.state.workspaceTitle = '2643【已完成】任务概览';
    await h.service.view(WS);
    assert.equal(h.file().closedAt, new Date(T0).toISOString());
    assert.equal(h.file().revision, 1, '收尾记录不改版本');
  } finally { h.cleanup(); }
});

test('保留期：收尾超过 retentionDays 的需求文件原子删除并通知监听者；收尾不久的空闲轮询跳过推导', async () => {
  const h = harness();
  try {
    const events: Array<{ need: string; file: unknown; status: string }> = [];
    h.service.onView(event => { events.push({ need: event.need, file: event.file, status: event.view.status }); });
    await h.service.register(mainCaller(), TWO_TICKETS);
    await h.service.register({ ...mainCaller({ role: 'main', need: '77' }), workspaceId: 'ws-77' }, TWO_TICKETS);
    h.state.workspaceTitle = '2643【已完成】任务概览';
    await h.service.view(WS);
    h.state.workspaceTitle = '2643【开发中】任务概览';

    // 收尾 15 天、最后更新也在 15 天前：77 照常推导，2643 删除。
    h.advance(15 * 24 * 60 * 60_000);
    events.length = 0;
    await h.service.refreshAll();
    assert.equal(existsSync(join(h.store.directory, '2643.json')), false);
    assert.equal(readdirSync(h.store.directory).some(name => name.includes('.deleted') || name.includes('.tmp')), false, '不留临时文件');
    assert.deepEqual(h.forgotten, ['2643']);
    assert.ok(events.some(event => event.need === '2643' && event.file === null), '告警模块收到需求消失的通知');
    assert.ok(events.some(event => event.need === '77' && event.status === 'ok'));
    assert.equal((await h.service.view(WS)).status, 'not-registered');
  } finally { h.cleanup(); }
});

test('空闲轮询：收尾但未过保留期、最近有更新的需求照常推导；收尾且很久没更新的跳过', async () => {
  const h = harness();
  try {
    await h.service.register(mainCaller(), TWO_TICKETS);
    h.state.workspaceTitle = '2643【已完成】任务概览';
    await h.service.view(WS);
    const before = h.state.collects;
    await h.service.refreshAll();
    assert.equal(h.state.collects, before + 1, '刚收尾、最近有更新：照常推导');
    // 手工把收尾时间改到保留期内、更新时间改到保留期外。
    const file = h.file();
    writeFileSync(join(h.store.directory, '2643.json'), JSON.stringify({ ...file, closedAt: new Date(T0 + 10 * 24 * 60 * 60_000).toISOString(), updatedAt: new Date(T0 - 20 * 24 * 60 * 60_000).toISOString() }));
    h.advance(12 * 24 * 60 * 60_000);
    const middle = h.state.collects;
    await h.service.refreshAll();
    assert.equal(h.state.collects, middle, '收尾且很久没更新：跳过');
    assert.equal(existsSync(join(h.store.directory, '2643.json')), true, '未过保留期不删');
  } finally { h.cleanup(); }
});

test('自动选中：按工作区和设备记录，接班到新工作区后还能自动选中一次', async () => {
  const h = harness();
  try {
    await h.service.register(mainCaller(), TWO_TICKETS);
    assert.deepEqual(await h.service.markExplorerDefault(WS, 'dev-1'), { already: false });
    assert.deepEqual(await h.service.markExplorerDefault(WS, 'dev-1'), { already: true });
    assert.ok(h.file().explorerDefaults[explorerDefaultKey(WS, 'dev-1')]);
    // 接班的主会话在新工作区写入后，需求属于新工作区。
    await h.service.update({ ...mainCaller(), agentId: 'main-2', workspaceId: 'ws-next' }, update({ changes: [{ op: 'ticket.state', ticket: 't1', state: 'done' }] }));
    assert.deepEqual(await h.service.markExplorerDefault('ws-next', 'dev-1'), { already: false });
    assert.deepEqual(await h.service.markExplorerDefault('ws-next', 'dev-1'), { already: true });
  } finally { h.cleanup(); }
});

test('事件编号：同一批两轮验收、两次退回都保留', async () => {
  const h = harness();
  try {
    await h.service.register(mainCaller(), TWO_TICKETS);
    await h.service.update(mainCaller(), update({ changes: [
      { op: 'acceptance', ticket: 't1', round: 1, result: 'returned', reason: '按钮不对' },
      { op: 'acceptance', ticket: 't1', round: 2, result: 'passed' },
      { op: 'rework', from: '验证中', to: '开发中', note: '第一次退回' },
      { op: 'rework', from: '验证中', to: '开发中', note: '第二次退回' },
    ] }));
    const events = h.file().events;
    assert.equal(events.filter(event => event.kind === 'acceptance').length, 2);
    assert.equal(events.filter(event => event.kind === 'rework').length, 2);
    assert.equal(new Set(events.map(event => event.id)).size, events.length);
  } finally { h.cleanup(); }
});

test('会话事实缓存：每轮只保留需求仍在引用或带本需求标签的会话；需求删除后整块丢掉', async () => {
  let remoteSessions = [fact('old-1'), fact('remote-1')];
  const collector = new FactsCollector(collectPort({
    remoteFacts: async () => ({ hostId: 'srv-b', collectedAt: new Date(T0).toISOString(), sessions: remoteSessions.map(item => ({ ...item, hostId: 'srv-b' })), missing: [] }),
  }));
  const file = needFile();
  file.tickets.t1!.sessions = ['remote-1', 'old-1'];
  await collector.collect(file);
  assert.equal(collector.cacheSize('2643'), 2);
  file.tickets.t1!.sessions = ['remote-1'];
  remoteSessions = [fact('remote-1')];
  await collector.collect(file);
  assert.equal(collector.cacheSize('2643'), 1, '不再引用的 old-1 被修剪');
  collector.forget('2643');
  assert.equal(collector.cacheSize(), 0);
});
