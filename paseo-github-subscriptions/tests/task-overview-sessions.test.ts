import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SessionFactsCollector,
  buildSessionFacts,
  ARCHIVED_CACHE_MS,
  WANTED_TTL_MS,
  contextOf,
  isWorking,
  firstParagraph,
  normalizeTodo,
  type SessionsPort,
  type TimelineEvent,
  type TimelineItemLike,
  type TimelinePage,
  type TrackedAgent,
} from '../server/modules/task-overview-sessions/collector.ts';
import { toTimelineEvent, toTrackedAgent, unavailableProviderIds } from '../server/modules/task-overview-sessions/index.ts';
import { TaskOverviewSessionFactsSchema } from '../shared/task-overview.ts';
import { nowDoing } from '../shared/task-overview-derive.ts';

const T0 = Date.parse('2026-12-01T08:00:00.000Z');
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
const flush = async () => { for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve)); };

function agent(id: string, extra: Partial<TrackedAgent> = {}): TrackedAgent {
  return { id, title: `会话${id}`, provider: 'claude', model: 'm', labels: { need: '2643', role: 'module' }, status: 'idle',
    archivedAt: null, createdAt: at(-3600), updatedAt: at(-60), activeTurn: null, pendingPermissions: [], lastUsage: null, ...extra };
}
const todoItem = (items: { text: string; status?: string; completed?: boolean; activeForm?: string }[]): TimelineItemLike =>
  ({ type: 'todo', items: items.map(item => ({ completed: item.status === 'completed', ...item })) });
const failed = (callId: string, name: string, error: unknown): TimelineItemLike => ({ type: 'tool_call', callId, name, status: 'failed', error });

class FakePort implements SessionsPort {
  handlers: Parameters<SessionsPort['watchAgents']>[0] | null = null;
  timelines = new Map<string, (event: TimelineEvent) => void>();
  released: string[] = [];
  /** 每个会话的分页：第 0 页是尾部，之后依次更早。 */
  pages = new Map<string, TimelinePage[]>();
  fetches: { id: string; direction: string; cursor?: unknown }[] = [];
  stored = new Map<string, TrackedAgent>();
  watchStopped = false;
  hangRelease = false;
  /** Provider 快照中已停用或不可用的 Provider。 */
  unavailable = new Set<string>();
  providersError: Error | null = null;
  modelWindows = new Map<string, number>();
  modelReads: string[] = [];
  /** 会话编号 → 读时间线时抛出的报错。 */
  failing = new Map<string, string>();
  async hostId() { return 'srv_test'; }
  async unavailableProviders() { if (this.providersError) throw this.providersError; return this.unavailable; }
  async modelWindow(provider: string, model: string) {
    const key = `${provider}:${model}`;
    this.modelReads.push(key);
    return this.modelWindows.get(key);
  }
  async watchAgents(handlers: Parameters<SessionsPort['watchAgents']>[0]) { this.handlers = handlers; return () => { this.watchStopped = true; }; }
  async fetchAgent(id: string) { return this.stored.get(id) ?? null; }
  subscribeTimeline(id: string, handler: (event: TimelineEvent) => void) {
    this.timelines.set(id, handler);
    return { ready: Promise.resolve(), release: () => { this.released.push(id); return this.hangRelease ? new Promise<void>(() => {}) : Promise.resolve(); } };
  }
  async fetchTimeline(id: string, options: { direction: 'tail' | 'before'; cursor?: unknown; limit: number }) {
    this.fetches.push({ id, direction: options.direction, cursor: options.cursor });
    const failure = this.failing.get(id);
    if (failure) throw new Error(failure);
    const pages = this.pages.get(id) ?? [];
    const index = options.direction === 'tail' ? 0 : Number(options.cursor);
    const page = pages[index] ?? { entries: [], startCursor: null, hasOlder: false };
    return { ...page, startCursor: index + 1 < pages.length ? index + 1 : null, hasOlder: index + 1 < pages.length };
  }
  emit(id: string, event: TimelineEvent) { this.timelines.get(id)!(event); }
  stream(id: string, seconds: number, item?: TimelineItemLike, type = 'timeline') {
    this.emit(id, { kind: 'stream', event: { type, ...(item ? { item } : {}) }, timestamp: at(seconds) });
  }
}

async function started(agents: TrackedAgent[], maxSubscriptions = 60, setup?: (port: FakePort) => void) {
  const port = new FakePort();
  setup?.(port);
  const logs: string[] = [];
  const collector = new SessionFactsCollector(port, { maxSubscriptions, now: () => T0, log: line => logs.push(line) });
  await collector.start();
  port.handlers!.snapshot(agents);
  await flush();
  return { port, collector, logs };
}
const one = async (collector: SessionFactsCollector, id: string) => (await collector.facts({ agentIds: [id] })).sessions[0]!;

test('上下文窗口优先用会话报告；仅 Provider 报告的占用可用模型窗口补齐', async () => {
  const rows = [
    agent('estimate', { lastUsage: { inputTokens: 520_000, contextWindowMaxTokens: 900_000 } }),
    agent('provided', { lastUsage: { contextWindowUsedTokens: 530_000, contextWindowMaxTokens: 900_000 } }),
    agent('lookup', { lastUsage: { contextWindowUsedTokens: 550_000 } }),
    agent('no-window', { model: 'other', lastUsage: { contextWindowUsedTokens: 550_000 } }),
  ];
  const { collector, port } = await started(rows, 60, port => { port.modelWindows.set('claude:m', 1_000_000); });
  try {
    const { sessions } = await collector.facts({ agentIds: rows.map(row => row.id) });
    const contexts = Object.fromEntries(sessions.map(fact => [fact.agentId, fact.context]));
    assert.deepEqual(contexts, {
      estimate: { source: 'estimate-input', usedTokens: 520_000 },
      lookup: { source: 'provider', usedTokens: 550_000, maxTokens: 1_000_000 },
      'no-window': { source: 'provider', usedTokens: 550_000 },
      provided: { source: 'provider', usedTokens: 530_000, maxTokens: 900_000 },
    });
    assert.deepEqual(port.modelReads.sort(), ['claude:m', 'claude:other']);
  } finally {
    await collector.stop();
  }
});

test('跟踪带 need 或 issue 标签的本机活动会话；归档、关闭、内部和没有标签的不跟踪', async () => {
  const { collector } = await started([
    agent('a'), agent('b', { labels: { issue: '101' } }), agent('c', { labels: {} }),
    agent('d', { archivedAt: at(-10) }), agent('e', { status: 'closed' }), agent('f', { internal: true }),
  ]);
  assert.deepEqual(collector.trackedIds().sort(), ['a', 'b']);
  await collector.stop();
});

test('补读：从尾部向前最多 3 页，找到最近的待办就停', async () => {
  const { port, collector } = await started([agent('a'), agent('b')], 60, p => {
    p.pages.set('a', [
      { entries: [{ item: { type: 'assistant_message', text: '在写' }, timestamp: at(-5) }], startCursor: null, hasOlder: true },
      { entries: [
        { item: todoItem([{ text: '旧', status: 'pending' }]), timestamp: at(-300) },
        { item: todoItem([{ text: '读需求', status: 'completed' }, { text: '写代码', status: 'in_progress', activeForm: '正在写代码' }]), timestamp: at(-200) },
        { item: { type: 'compaction', status: 'completed' }, timestamp: at(-100) },
      ], startCursor: null, hasOlder: true },
      { entries: [{ item: todoItem([{ text: '更旧', status: 'pending' }]), timestamp: at(-900) }], startCursor: null, hasOlder: false },
    ]);
    p.pages.set('b', [0, 1, 2, 3].map(() => ({ entries: [{ item: { type: 'reasoning', text: 'x' }, timestamp: at(-50) }], startCursor: null, hasOlder: true })));
  });
  assert.deepEqual(port.fetches.filter(f => f.id === 'a').map(f => f.direction), ['tail', 'before'], '找到待办后不再读第 3 页');
  assert.equal(port.fetches.filter(f => f.id === 'b').length, 3, '最多 3 页');
  const facts = await one(collector, 'a');
  assert.deepEqual(facts.todo?.items.map(item => item.text), ['读需求', '写代码']);
  assert.equal(facts.todo?.hasProgressState, true);
  assert.equal(facts.lastActivityAt, at(-5));
  assert.equal(facts.activitySource, 'timeline');
  assert.deepEqual(facts.compactions, [at(-100)]);
  TaskOverviewSessionFactsSchema.parse(facts);
  await collector.stop();
});

test('时间线事件：任何事件更新活动时间，待办替换缓存，压缩记时间', async () => {
  const { port, collector } = await started([agent('a')]);
  port.stream('a', 10, todoItem([{ text: '一', status: 'in_progress' }]));
  port.stream('a', 20, todoItem([{ text: '一', status: 'completed' }, { text: '二', status: 'in_progress' }]));
  port.stream('a', 30, { type: 'compaction', status: 'loading' });
  port.stream('a', 31, { type: 'compaction', status: 'completed' });
  port.stream('a', 40, undefined, 'usage_updated');
  const facts = await one(collector, 'a');
  assert.deepEqual(facts.todo?.items.map(item => `${item.text}:${item.status}`), ['一:completed', '二:in_progress']);
  assert.equal(facts.todo?.at, at(20));
  assert.deepEqual(facts.compactions, [at(31)]);
  assert.equal(facts.lastActivityAt, at(40));
  await collector.stop();
});

test('失败哈希：同名工具同样错误累计，同一调用只计一次，换错误、成功或新一轮时重置，不保存原文', async () => {
  const { port, collector } = await started([agent('a')]);
  port.stream('a', 1, failed('c1', 'Bash', { message: '超时' }));
  port.stream('a', 2, failed('c1', 'Bash', { message: '超时' }));
  port.stream('a', 3, failed('c2', 'Bash', { message: '超时' }));
  port.stream('a', 4, failed('c3', 'Bash', { message: '超时' }));
  let facts = await one(collector, 'a');
  assert.equal(facts.failureStreak?.count, 3);
  assert.equal(facts.failureStreak?.toolName, 'Bash');
  assert.match(facts.failureStreak!.errorHash, /^[0-9a-f]{16}$/);
  assert.equal(JSON.stringify(facts).includes('超时'), false, '不保存错误原文');
  port.stream('a', 5, failed('c4', 'Bash', { message: '权限不足' }));
  assert.equal((await one(collector, 'a')).failureStreak?.count, 1);
  port.stream('a', 6, { type: 'tool_call', callId: 'c5', name: 'Bash', status: 'completed', error: null });
  assert.equal((await one(collector, 'a')).failureStreak, null);
  port.stream('a', 7, failed('c6', 'Read', 'x'));
  port.stream('a', 8, undefined, 'turn_started');
  facts = await one(collector, 'a');
  assert.equal(facts.failureStreak, null);
  await collector.stop();
});

test('Provider 差异：ACP 没有进行中状态；Codex 现在在做取进行中项文字；云端会话没有待办', async () => {
  const acp = normalizeTodo({ type: 'todo', items: [{ text: '读需求', completed: true }, { text: '写方案', completed: false }] }, at(0))!;
  assert.equal(acp.hasProgressState, false);
  assert.deepEqual(acp.items.map(item => item.status), ['completed', 'pending']);
  assert.deepEqual(nowDoing({ todo: acp, lastReply: null }), { text: '写方案', guessed: true });
  const codex = normalizeTodo({ type: 'todo', items: [{ id: '0', text: '改接口', status: 'in_progress', completed: false }] }, at(0))!;
  assert.equal(codex.hasProgressState, true);
  assert.deepEqual(nowDoing({ todo: codex, lastReply: null }), { text: '改接口', guessed: false });

  const { port, collector } = await started([agent('cloud', { provider: 'cloud-session' })]);
  port.stream('cloud', 1, todoItem([{ text: '不应出现', status: 'pending' }]));
  const facts = await one(collector, 'cloud');
  assert.equal(facts.todo, null);
  assert.equal(facts.lastActivityAt, at(1));
  await collector.stop();
});

test('订阅恢复和时间线替换时重新补读', async () => {
  const { port, collector } = await started([agent('a')]);
  const before = port.fetches.length;
  port.emit('a', { kind: 'restored' });
  await flush();
  port.emit('a', { kind: 'replacement' });
  await flush();
  assert.equal(port.fetches.length - before, 2);
  await collector.stop();
});

test('时间线回退后重新读取待办，并丢弃被移除的回复与压缩记录', async () => {
  const { port, collector } = await started([agent('a')]);
  port.stream('a', 10, todoItem([{ text: '被移除的待办', status: 'in_progress' }]));
  port.stream('a', 11, { type: 'compaction', status: 'completed' });
  port.pages.set('a', [{ entries: [
    { item: { type: 'assistant_message', text: '被移除的回复' }, timestamp: at(12) },
  ], startCursor: null, hasOlder: false }]);
  await collector.onTurnEnded('a', null);
  assert.ok((await one(collector, 'a')).lastReply);

  port.pages.set('a', [{ entries: [
    { item: todoItem([{ text: '仍存在的待办', status: 'pending' }]), timestamp: at(2) },
  ], startCursor: null, hasOlder: false }]);
  port.emit('a', toTimelineEvent({ event: { type: 'rewind', seq: 42, retireFromSeq: 10 } }));
  const facts = await one(collector, 'a');
  assert.deepEqual(facts.todo?.items.map(item => item.text), ['仍存在的待办']);
  assert.equal(facts.lastReply, null);
  assert.deepEqual(facts.compactions, []);
  await collector.stop();
});

test('一轮结束：读尾部 1 页，取本轮最后回复的第一段，最多 200 字', async () => {
  const long = `${'很长的说明'.repeat(60)}\n\n第二段不要`;
  const { port, collector } = await started([agent('a')], 60, p => p.pages.set('a', [{ entries: [
    { item: { type: 'assistant_message', text: '上一轮' }, timestamp: at(1), turnId: 't0' },
    { item: { type: 'assistant_message', text: long }, timestamp: at(2), turnId: 't1' },
    { item: { type: 'tool_call', name: 'Bash', status: 'completed' }, timestamp: at(3), turnId: 't1' },
  ], startCursor: null, hasOlder: false }]));
  const fetchesBefore = port.fetches.length;
  await collector.onTurnEnded('a', 't1');
  assert.equal(port.fetches.length - fetchesBefore, 1);
  assert.equal(port.fetches.at(-1)!.direction, 'tail');
  const facts = await one(collector, 'a');
  assert.equal([...facts.lastReply!.text].length, 200);
  assert.ok(facts.lastReply!.text.endsWith('…'));
  assert.equal(facts.lastReply!.text.includes('第二段'), false);
  assert.equal(firstParagraph('第一段\n\n第二段'), '第一段');
  await collector.onTurnEnded('untracked', 't1');
  await collector.stop();
});

test('订阅上限：先跟踪运行中的会话，再按最近活动排序', async () => {
  const { collector } = await started([
    agent('old', { updatedAt: at(-500) }),
    agent('recent', { updatedAt: at(-10) }),
    agent('busy', { status: 'running', updatedAt: at(-900) }),
  ], 2);
  assert.deepEqual(collector.trackedIds().sort(), ['busy', 'recent']);
  const facts = await one(collector, 'old');
  assert.equal(facts.activitySource, 'updated-at', '超出上限的会话仍有基础事实');
  await collector.stop();
});

test('释放：会话归档或关闭后释放订阅；停止时释放全部订阅和会话列表订阅，不被卡住', async () => {
  const { port, collector } = await started([agent('a'), agent('b'), agent('c')]);
  port.handlers!.upsert(agent('a', { archivedAt: at(1) }));
  port.handlers!.upsert(agent('b', { status: 'closed' }));
  await flush();
  assert.deepEqual(port.released.sort(), ['a', 'b']);
  assert.deepEqual(collector.trackedIds(), ['c']);
  port.handlers!.remove('c');
  await flush();
  assert.deepEqual(collector.trackedIds(), []);

  port.handlers!.upsert(agent('d'));
  await flush();
  port.hangRelease = true;
  const begin = Date.now();
  await collector.stop();
  assert.ok(Date.now() - begin < 3_000, '释放挂起时不拖住停止');
  assert.equal(port.watchStopped, true);
  assert.ok(port.released.includes('d'));
  port.handlers!.upsert(agent('e'));
  assert.deepEqual(collector.trackedIds(), [], '停止后不再订阅');
});

test('查询：找不到的编号进 missing；need 查询带上未关联会话；点名的无标签会话也开始跟踪；归档会话按编号读', async () => {
  const { port, collector } = await started([agent('a'), agent('x', { labels: {} }), agent('other', { labels: { need: '9999' } })], 60, p => {
    p.stored.set('gone', agent('gone', { archivedAt: at(-30), status: 'closed' }));
  });
  const result = await collector.facts({ agentIds: ['x', 'gone', 'nope'], need: '2643' });
  assert.deepEqual(result.sessions.map(item => item.agentId), ['a', 'gone', 'x']);
  assert.deepEqual(result.missing, ['nope']);
  assert.equal(result.hostId, 'srv_test');
  assert.ok(collector.trackedIds().includes('x'));
  assert.equal(collector.trackedIds().includes('gone'), false);
  assert.equal(result.sessions.find(item => item.agentId === 'gone')!.archivedAt, at(-30));
  assert.ok(port.timelines.has('x'));
  await collector.stop();
});

test('会话事实：上下文来源、待审批与待答提问、工作中判定', () => {
  assert.deepEqual(contextOf({ contextWindowUsedTokens: 1000, contextWindowMaxTokens: 200_000, inputTokens: 5 }), { source: 'provider', usedTokens: 1000, maxTokens: 200_000 });
  assert.deepEqual(contextOf({ inputTokens: 5000 }), { source: 'estimate-input', usedTokens: 5000 });
  assert.deepEqual(contextOf(null), { source: 'unknown', unknownReason: 'no-data' }, '没有用量记录：本轮结束前暂时没有数据');
  assert.deepEqual(contextOf({}), { source: 'unknown', unknownReason: 'not-reported' }, '有用量记录但没有 token 数：Provider 不报告');
  const facts = buildSessionFacts(agent('a', {
    status: 'idle', backgroundWork: { count: 1, runningCount: 1 }, activeTurn: { turnId: 't', startedAt: at(-30) },
    pendingPermissions: [{ id: 'p1', kind: 'tool', name: 'Bash', title: '运行命令' }, { id: 'q1', kind: 'question', name: 'AskUserQuestion' }],
  }), undefined, { hostId: 'h', nowIso: at(0), tracked: false });
  assert.equal(facts.working, true);
  assert.deepEqual(facts.pendingPermissions, [{ id: 'p1', title: '运行命令' }]);
  assert.deepEqual(facts.pendingQuestions, [{ id: 'q1', title: 'AskUserQuestion' }]);
  assert.equal(facts.activitySource, 'active-turn');
  TaskOverviewSessionFactsSchema.parse(facts);
});

test('工作中判定只看状态和当前这一轮，后台任务（例如等 CI）不算', () => {
  const base = { hostId: 'h', nowIso: at(0), tracked: false };
  const waitingCi = buildSessionFacts(agent('a', { status: 'idle', activeTurn: null, backgroundWork: { count: 1, runningCount: 1 } }), undefined, base);
  assert.equal(waitingCi.working, false, '只有后台任务时不算运行中，不会被判为卡住');
  assert.equal(isWorking({ status: 'running', activeTurn: null }), true);
  assert.equal(isWorking({ status: 'initializing', activeTurn: null }), true);
  assert.equal(isWorking({ status: 'idle', activeTurn: { turnId: 't', startedAt: at(-5) } }), true);
  assert.equal(isWorking({ status: 'error', activeTurn: { turnId: 't', startedAt: at(-5) } }), false);
});

test('已归档会话的快照缓存 5 分钟，过期后重读', async () => {
  const port = new FakePort();
  let now = T0;
  port.stored.set('gone', agent('gone', { archivedAt: at(-30), status: 'closed' }));
  const reads: string[] = [];
  const fetchAgent = port.fetchAgent.bind(port);
  port.fetchAgent = async (id: string) => { reads.push(id); return fetchAgent(id); };
  const collector = new SessionFactsCollector(port, { maxSubscriptions: 10, now: () => now });
  await collector.start();
  port.handlers!.snapshot([]);
  await flush();
  await collector.facts({ agentIds: ['gone'] });
  now += ARCHIVED_CACHE_MS - 1000;
  const cached = await collector.facts({ agentIds: ['gone'] });
  assert.equal(cached.sessions[0]!.archivedAt, at(-30));
  assert.deepEqual(reads, ['gone'], '缓存期内不重读');
  now += 2000;
  await collector.facts({ agentIds: ['gone'] });
  assert.deepEqual(reads, ['gone', 'gone'], '过期后重读');
  port.stored.set('alive', agent('alive', { status: 'idle' }));
  await collector.facts({ agentIds: ['alive'] });
  await collector.facts({ agentIds: ['alive'] });
  assert.deepEqual(reads.filter(id => id === 'alive'), ['alive', 'alive'], '未归档会话不缓存');
  await collector.stop();
});

test('Paseo 事件与快照转换', () => {
  assert.deepEqual(toTimelineEvent({ event: { type: 'subscription_restored' } }), { kind: 'restored' });
  assert.deepEqual(toTimelineEvent({ event: { type: 'replacement', epoch: 'e' } }), { kind: 'replacement' });
  assert.deepEqual(toTimelineEvent({ event: { type: 'error', error: '断开' } }), { kind: 'error', error: '断开' });
  assert.deepEqual(toTimelineEvent({ event: { type: 'timeline', item: { type: 'todo', items: [] }, turnId: 't' }, timestamp: at(1) }),
    { kind: 'stream', event: { type: 'timeline', item: { type: 'todo', items: [] }, turnId: 't' }, timestamp: at(1) });
  const tracked = toTrackedAgent({ id: 'a', title: null, provider: 'codex', model: null, status: 'running', createdAt: at(0), updatedAt: at(0),
    pendingPermissions: [{ id: 'p', kind: 'question', name: 'ask' }], lastUsage: { inputTokens: 3 } });
  assert.equal(tracked.workspaceId, null);
  assert.deepEqual(tracked.labels, {});
  assert.deepEqual(tracked.pendingPermissions, [{ id: 'p', kind: 'question', name: 'ask', title: null }]);
});

test('最后回复摘要：跳过空行、分隔线、只有标题符号的行和代码围栏行，取第一段有实际文字的内容', () => {
  assert.equal(firstParagraph('---\n\n已完成登记模块的修复。\n下一步跑测试。\n\n第二段'), '已完成登记模块的修复。 下一步跑测试。');
  assert.equal(firstParagraph('\n\n***\n___\n- - -\n#\n##\n正文'), '正文');
  assert.equal(firstParagraph('```ts\nconst a = 1;\n```\n说明'), 'const a = 1;');
  assert.equal(firstParagraph('~~~\n\n结论'), '结论');
  assert.equal(firstParagraph('第一行\n---\n第二行'), '第一行', '分隔线结束一段');
  assert.equal(firstParagraph('## 进展\n\n正文'), '## 进展', '有文字的标题算实际内容');
  assert.equal(firstParagraph('- 列表项\n- 第二项'), '- 列表项 - 第二项', '列表项不是分隔线');
  assert.equal(firstParagraph('***重点***'), '***重点***');
  assert.equal(firstParagraph('---\n\n```\n'), '');
  const long = firstParagraph(`---\n${'字'.repeat(300)}`);
  assert.equal([...long].length, 200);
  assert.ok(long.endsWith('…'));
});

test('一轮结束：回复以分隔线开头时，最后回复取分隔线后的正文', async () => {
  const { collector } = await started([agent('a', { provider: 'codex' })], 60, p => p.pages.set('a', [{ entries: [
    { item: { type: 'assistant_message', text: '---\n\n**进展**：测试已通过。\n\n---\n细节' }, timestamp: at(2), turnId: 't1' },
  ], startCursor: null, hasOlder: false }]));
  await collector.onTurnEnded('a', 't1');
  const facts = await one(collector, 'a');
  assert.equal(facts.lastReply?.text, '**进展**：测试已通过。');
  assert.deepEqual(nowDoing(facts), { text: '**进展**：测试已通过。', guessed: true });
  await collector.stop();
});

const DAY = 24 * 60 * 60_000;
test('跟踪范围：带标签的会话只在最近 3 天有活动或在运行时跟踪；已登记需求的会话和工单关联的会话不受时间窗限制', async () => {
  const { port, collector } = await started([
    agent('recent', { updatedAt: at(-2 * DAY / 1000) }),
    agent('stale', { labels: { need: '2643' }, updatedAt: at(-60 * DAY / 1000) }),
    agent('stale-issue', { labels: { issue: '2643' }, updatedAt: at(-60 * DAY / 1000) }),
    agent('old', { labels: { need: '1000' }, updatedAt: at(-60 * DAY / 1000) }),
    agent('old-running', { labels: { need: '1001' }, status: 'running', updatedAt: at(-60 * DAY / 1000) }),
    agent('linked', { labels: {}, updatedAt: at(-60 * DAY / 1000) }),
    agent('unlabeled', { labels: {}, updatedAt: at(-10) }),
  ]);
  assert.deepEqual(collector.trackedIds().sort(), ['old-running', 'recent'], '启动时只跟踪最近活动或在运行的带标签会话');
  assert.equal(port.fetches.some(fetch => fetch.id === 'old'), false, '不跟踪的旧会话不补读');

  // 登记模块查询需求 2643 和工单关联的会话后，这些会话开始跟踪。
  await collector.facts({ agentIds: ['linked'], need: '2643' });
  await flush();
  assert.deepEqual(collector.trackedIds().sort(), ['linked', 'old-running', 'recent', 'stale', 'stale-issue']);
  assert.equal(collector.trackedIds().includes('old'), false, '没有登记的需求的旧会话仍不跟踪');
  await collector.stop();
});

test('跟踪范围：时间窗可配置；已登记需求的记录 15 分钟没被查询就过期', async () => {
  const port = new FakePort();
  let now = T0;
  const collector = new SessionFactsCollector(port, { maxSubscriptions: 60, recentActivityMs: 1 * DAY, now: () => now });
  await collector.start();
  port.handlers!.snapshot([agent('two-days', { updatedAt: at(-2 * DAY / 1000) }), agent('hour', { labels: { need: '7' }, updatedAt: at(-3600) })]);
  await flush();
  assert.deepEqual(collector.trackedIds(), ['hour']);
  await collector.facts({ need: '2643' });
  await flush();
  assert.deepEqual(collector.trackedIds().sort(), ['hour', 'two-days']);
  now += WANTED_TTL_MS + 1;
  port.handlers!.upsert(agent('hour', { labels: { need: '7' }, updatedAt: at(-3600) }));
  await flush();
  assert.deepEqual(collector.trackedIds(), ['hour']);
  await collector.stop();
});

test('Provider 不可用：快照中停用的 Provider 不订阅、不补读、不报错，会话事实标来源不可用', async () => {
  const { port, collector, logs } = await started([
    agent('ok', { provider: 'codex-4' }),
    agent('off', { provider: 'codex-2' }),
    agent('off-linked', { provider: 'codex-3', labels: {} }),
  ], 60, p => { p.unavailable = new Set(['codex-2', 'codex-3']); });
  assert.deepEqual(collector.trackedIds(), ['ok']);
  const result = await collector.facts({ agentIds: ['off-linked'], need: '2643' });
  await flush();
  assert.deepEqual(collector.trackedIds(), ['ok'], '被查询也不订阅');
  assert.equal(port.timelines.has('off') || port.timelines.has('off-linked'), false);
  assert.equal(port.fetches.some(fetch => fetch.id === 'off' || fetch.id === 'off-linked'), false, '不补读');
  const byId = new Map(result.sessions.map(item => [item.agentId, item]));
  assert.equal(byId.get('off')?.providerUnavailable, true);
  assert.equal(byId.get('off-linked')?.providerUnavailable, true);
  assert.equal(byId.get('ok')?.providerUnavailable, undefined);
  TaskOverviewSessionFactsSchema.parse(byId.get('off'));
  assert.deepEqual(logs, []);
  await collector.stop();
});

test('Provider 不可用：快照没标出时按守护进程报错判定，停止跟踪且不记日志', async () => {
  const { collector, logs } = await started([agent('legacy', { provider: 'codex-9' })], 60, p => {
    p.failing.set('legacy', "Agent legacy references unavailable provider 'codex-9'");
  });
  const facts = await one(collector, 'legacy');
  assert.equal(facts.providerUnavailable, true);
  assert.deepEqual(collector.trackedIds(), [], '判定后不再跟踪');
  assert.deepEqual(logs, []);
  await collector.stop();
});

test('日志：同一个会话的同一种失败只记一次；读不到 Provider 状态时记一次并照常跟踪', async () => {
  const { port, collector, logs } = await started([agent('a'), agent('b')], 60, p => {
    p.failing.set('a', '网络断开');
    p.failing.set('b', '网络断开');
    p.providersError = new Error('守护进程忙');
  });
  assert.deepEqual(collector.trackedIds().sort(), ['a', 'b']);
  port.emit('a', { kind: 'restored' });
  port.emit('a', { kind: 'replacement' });
  await flush();
  await collector.onTurnEnded('a', 't1');
  await collector.onTurnEnded('a', 't2');
  const backfillLogs = logs.filter(line => line.startsWith('补读时间线失败'));
  assert.equal(backfillLogs.length, 2, '两个会话各一次');
  assert.ok(backfillLogs.some(line => line.includes('会话 a')) && backfillLogs.some(line => line.includes('会话 b')));
  assert.equal(logs.filter(line => line.startsWith('读取最后回复失败')).length, 1);
  assert.equal(logs.filter(line => line.startsWith('读取 Provider 状态失败')).length, 1);
  await collector.stop();
});

test('Provider 快照转不可用集合：停用或 unavailable 才算', () => {
  assert.deepEqual([...unavailableProviderIds([
    { provider: 'codex', enabled: true, status: 'ready' },
    { provider: 'codex-2', enabled: false, status: 'unavailable' },
    { provider: 'codex-3', enabled: false, status: 'ready' },
    { provider: 'x', enabled: true, status: 'unavailable' },
    { provider: 'loading', enabled: true, status: 'loading' },
    { provider: 'err', enabled: true, status: 'error' },
  ])].sort(), ['codex-2', 'codex-3', 'x']);
});
