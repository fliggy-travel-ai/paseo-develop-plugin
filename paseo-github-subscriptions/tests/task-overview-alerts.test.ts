import test from 'node:test';
import assert from 'node:assert/strict';
import { TASK_OVERVIEW_DEFAULTS, type TaskOverviewNeedFile, type TaskOverviewSessionFacts, type TaskOverviewView } from '../shared/task-overview.ts';
import { buildTaskOverviewView } from '../shared/task-overview-derive.ts';
import { factsFromSnapshot, type SnapshotLike } from '../server/modules/task-overview-registry/fallback.ts';
import { AlertsRuntime, isUnknownOutcome, type AlertsPort } from '../server/modules/task-overview-alerts/runtime.ts';
import { DeadlineError } from '../server/core/hosts.ts';
import { recoveredKeys } from '../server/modules/task-overview-alerts/rules.ts';
import { taskOverviewAlertsModule } from '../server/modules/task-overview-alerts/index.ts';
import { TodoRuntime, type NeedYouTodo } from '../server/todo.ts';
import { TodoLocalSnapshotSchema } from '../shared/todo.ts';

const T0 = Date.parse('2026-12-01T08:00:00.000Z');
const MIN = 60_000;
const SELF = 'srv-self';

function needFile(overrides: Partial<TaskOverviewNeedFile> = {}): TaskOverviewNeedFile {
  return {
    version: 1, need: '2643', revision: 1, createdAt: '2026-12-01T07:00:00.000Z', updatedAt: '2026-12-01T07:00:00.000Z', title: '任务概览',
    hostId: SELF, workspaceId: 'ws-main', mainAgentId: 'main-1', lastStage: null, repoStages: {}, rework: [], loopMarks: {}, alerts: {},
    recentOps: [], events: [], explorerDefaults: {}, closedAt: null,
    tickets: {
      t1: { key: 't1', title: '契约', dependsOn: [], sessions: ['c1'], unlinked: [], order: 0, registered: null, acceptance: [], handoffs: [] },
      t2: { key: 't2', title: '登记', dependsOn: [], sessions: ['c2'], unlinked: [], order: 1, registered: null, acceptance: [], handoffs: [] },
    },
    ...overrides,
  };
}

function fact(id: string, overrides: Partial<SnapshotLike> = {}): TaskOverviewSessionFacts {
  return factsFromSnapshot({
    id, title: `会话${id}`, provider: 'claude', model: 'opus', labels: { need: '2643', role: 'module' }, workspaceId: 'ws-child', status: 'idle',
    archivedAt: null, createdAt: new Date(T0 - 10 * MIN).toISOString(), updatedAt: new Date(T0 - MIN).toISOString(), ...overrides,
  } as SnapshotLike, SELF, new Date(T0).toISOString());
}

const running = (startedMinutesAgo = 1) => ({ status: 'running', activeTurn: { turnId: 'turn', startedAt: new Date(T0 - startedMinutesAgo * MIN).toISOString() } });
const near = { lastUsage: { contextWindowUsedTokens: 180_000, contextWindowMaxTokens: 200_000 } };
const ok = { lastUsage: { contextWindowUsedTokens: 50_000, contextWindowMaxTokens: 200_000 } };

function view(file: TaskOverviewNeedFile, facts: TaskOverviewSessionFacts[], nowMs = T0, partial = false): TaskOverviewView {
  return buildTaskOverviewView({
    file, workspaceTitle: '2643【开发中】任务概览', facts, thresholds: TASK_OVERVIEW_DEFAULTS, nowMs,
    hosts: [{ hostId: SELF, name: '本机', state: partial ? 'partial' : 'ok', error: null, collectedAt: null }],
  });
}

function harness(options: { sendFails?: boolean; sendError?: string; announce?: boolean | 'unknown'; mainArchived?: boolean; writeFails?: boolean } = {}) {
  let alerts: TaskOverviewNeedFile['alerts'] = {};
  const sent: string[] = [];
  const spoken: string[] = [];
  let now = T0;
  let sendFails = options.sendFails ?? false;
  const port: AlertsPort = {
    now: () => now,
    readSession: async () => ({ archivedAt: options.mainArchived ? '2026-12-01T00:00:00Z' : null }),
    send: async (_agentId, text) => { sent.push(text); if (sendFails) throw new Error(options.sendError ?? 'Agent not found'); },
    writeAlerts: async (_need, change) => { if (options.writeFails) throw new Error('磁盘已满'); alerts = change({ ...alerts }); return alerts; },
    announce: async id => {
      if (!options.announce) return 'skipped';
      spoken.push(id);
      return options.announce === 'unknown' ? 'unknown' : 'played';
    },
    log: () => {},
  };
  const runtime = new AlertsRuntime(port, { alertContext: true, alertStuck: true, needYouSpeech: true, stuckMinutes: 15, unknownReviewMinutes: 45 });
  const handle = async (facts: TaskOverviewSessionFacts[], fileOverrides: Partial<TaskOverviewNeedFile> = {}, partial = false) => {
    const file = needFile({ alerts, ...fileOverrides });
    await runtime.handle({ need: '2643', file, view: view(file, facts, now, partial) });
  };
  /** 用同一份旧文件连续推两次（模拟排队的旧视图）。 */
  const handleStale = async (facts: TaskOverviewSessionFacts[], times: number) => {
    const file = needFile({ alerts });
    for (let index = 0; index < times; index++) await runtime.handle({ need: '2643', file, view: view(file, facts, now) });
  };
  return {
    runtime, sent, spoken, handle, handleStale,
    alerts: () => alerts,
    advance: (ms: number) => { now += ms; },
    setSendFails: (value: boolean) => { sendFails = value; },
  };
}

test('上下文达到阈值：同一条件只发一次，消息写会话名称、数字和来源', async () => {
  const h = harness();
  await h.handle([fact('c1', { ...running(), ...near })]);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0]!, /子会话「会话c1」（c1，主机 本机）上下文 180k \/ 200k tokens（来源：Provider 报告），已达到阈值 160k/);
  assert.ok(h.alerts()['context:c1']);
  await h.handle([fact('c1', { ...running(), ...near })]);
  await h.handle([fact('c1', { ...near })]);
  assert.equal(h.sent.length, 1, '条件持续时不重复');
});

test('恢复后清除记录，再越过时再发；上下文暂时未知不算恢复', async () => {
  const h = harness();
  await h.handle([fact('c1', { ...running(), ...near })]);
  await h.handle([fact('c1', { ...running() })]);
  assert.ok(h.alerts()['context:c1'], '上下文未知（例如守护进程重启后）保留记录');
  await h.handle([fact('c1', { ...running(), ...ok })]);
  assert.equal(h.alerts()['context:c1'], undefined, '回到阈值以下清除');
  await h.handle([fact('c1', { ...running(), ...near })]);
  assert.equal(h.sent.length, 2);
});

test('上下文未知：本轮运行超过 unknownReviewMinutes 才提示一次人工检查；有数字后清除', async () => {
  const h = harness();
  const old = { createdAt: new Date(T0 - 600 * MIN).toISOString() };
  // 本轮开始得早，会同时触发“卡住”告警；这里只看上下文未知的提示。
  const unknownSent = () => h.sent.filter(text => /上下文用量未知/.test(text));
  await h.handle([fact('c1', { ...old, ...running(30) })]);
  assert.equal(unknownSent().length, 0, '本轮不到 45 分钟；从本轮开始时间起算，不看会话创建时间');
  await h.handle([fact('c1', old)]);
  assert.equal(unknownSent().length, 0, '空闲的会话不提示');
  await h.handle([fact('c1', { ...old, ...running(60) })]);
  assert.equal(unknownSent().length, 1);
  assert.match(unknownSent()[0]!, /上下文用量未知.*超过 45 分钟.*人工检查/);
  assert.match(unknownSent()[0]!, /（(还没有用量数据|Provider 不报告上下文用量)/, '写明上下文未知的原因');
  await h.handle([fact('c1', old)]);
  await h.handle([fact('c1', { ...old, ...running(70) })]);
  assert.equal(unknownSent().length, 1, '只提示一次，空闲后再运行也不重复');
  await h.handle([fact('c1', { ...old, ...running(70), ...ok })]);
  assert.equal(h.alerts()['context-unknown:c1'], undefined);
});

test('卡住：发一次；恢复后清除；部分数据时会话缺失保留记录，完整数据时清除', async () => {
  const h = harness();
  const stuck = fact('c2', { ...running(20), updatedAt: new Date(T0 - 20 * MIN).toISOString() });
  assert.equal(stuck.lastActivityAt, new Date(T0 - 20 * MIN).toISOString());
  await h.handle([stuck]);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0]!, /会话c2.*已 20 分钟没有活动（阈值 15 分钟/);
  await h.handle([], {}, true);
  assert.ok(h.alerts()['stuck:c2'], '另一台主机读不到时保留');
  await h.handle([]);
  assert.equal(h.alerts()['stuck:c2'], undefined);
});

test('多个新条件合成一条消息；主会话和被接替会话不告警', async () => {
  const h = harness();
  const replaced = needFile().tickets;
  replaced.t2!.handoffs = [{ from: 'c2', to: 'c3', kind: 'replace', at: '2026-12-01T07:30:00.000Z' }];
  await h.handle([
    fact('c1', { ...running(), ...near }),
    fact('c2', { ...running(20), ...near, updatedAt: new Date(T0 - 20 * MIN).toISOString() }),
    fact('main-1', { ...running(30), ...near, labels: { role: 'main', need: '2643' } }),
  ], { tickets: replaced });
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0]!, /会话c1/);
  assert.doesNotMatch(h.sent[0]!, /会话c2|main-1/);
});

test('发送明确失败不记为已发，下次推导再试；主会话已归档时不发', async () => {
  const h = harness({ sendFails: true });
  await h.handle([fact('c1', { ...running(), ...near })]);
  assert.deepEqual(h.alerts(), {});
  h.setSendFails(false);
  await h.handle([fact('c1', { ...running(), ...near })]);
  assert.equal(h.sent.length, 2);
  assert.ok(h.alerts()['context:c1']);
  assert.equal(h.alerts()['context:c1']!.outcome, undefined);

  const archived = harness({ mainArchived: true });
  await archived.handle([fact('c1', { ...running(), ...near })]);
  assert.equal(archived.sent.length, 0);
  assert.deepEqual(archived.alerts(), {});
});

test('发送超时按结果未知：记为已尝试，不自动重发', async () => {
  const h = harness({ sendFails: true, sendError: '来源主机响应超时' });
  await h.handle([fact('c1', { ...running(), ...near })]);
  assert.equal(h.sent.length, 1);
  assert.equal(h.alerts()['context:c1']!.outcome, 'unknown');
  await h.handle([fact('c1', { ...running(), ...near })]);
  assert.equal(h.sent.length, 1, '结果未知时不重发');
});

test('发送成功后先更新内存记录：写盘失败、或排队的旧视图都不会重发', async () => {
  const failing = harness({ writeFails: true });
  await failing.handle([fact('c1', { ...running(), ...near })]);
  await failing.handle([fact('c1', { ...running(), ...near })]);
  assert.equal(failing.sent.length, 1, '写盘失败也不在本进程内重发');

  const stale = harness();
  await stale.handleStale([fact('c1', { ...running(), ...near })], 3);
  assert.equal(stale.sent.length, 1);
});

const blocked = (at = '2026-12-01T07:40:00.000Z') => {
  const tickets = needFile().tickets;
  tickets.t1!.registered = { state: 'blocked', blockedNeeds: '批准生产部署', waitingOn: [], at, by: 'main-1' };
  return tickets;
};

test('「需要你」：主会话登记的进入待办并播报一次；权限请求不重复加入；解除后移出', async () => {
  const h = harness({ announce: true });
  const withPermission = fact('c2', { ...running(), pendingPermissions: [{ id: 'p1', kind: 'tool', name: 'Bash', title: '运行命令' }] });
  await h.handle([fact('c1', running()), withPermission], { tickets: blocked() });
  const entries = h.runtime.needYou();
  assert.equal(entries.length, 1, '权限请求的「需要你」已在人工待办中，不重复');
  assert.equal(entries[0]!.text, '需要你：批准生产部署');
  assert.equal(entries[0]!.at, '2026-12-01T07:40:00.000Z');
  assert.equal(h.spoken.length, 1);
  assert.ok(h.alerts()[`need-you:${entries[0]!.key}`]);

  await h.handle([fact('c1', running()), withPermission], { tickets: blocked() });
  assert.equal(h.spoken.length, 1, '同一卡点只播报一次');

  await h.handle([fact('c1', running()), withPermission]);
  assert.deepEqual(h.runtime.needYou(), []);
  assert.deepEqual(Object.keys(h.alerts()), [], '卡点解除后清除播报记录');
});

test('「需要你」：播报回执未知时记为已尝试，不再自动重播，仍留在待办', async () => {
  const h = harness({ announce: 'unknown' });
  await h.handle([fact('c1', running())], { tickets: blocked() });
  const key = h.runtime.needYou()[0]!.key;
  assert.equal(h.alerts()[`need-you:${key}`]!.outcome, 'unknown');
  await h.handle([fact('c1', running())], { tickets: blocked() });
  assert.equal(h.spoken.length, 1);
  assert.equal(h.runtime.needYou().length, 1);
});

test('「需要你」：需求消失、损坏或视图不是 ok 时从待办清除', async () => {
  const h = harness({ announce: true });
  await h.handle([fact('c1', running())], { tickets: blocked() });
  assert.equal(h.runtime.needYou().length, 1);
  const file = needFile({ tickets: blocked() });
  await h.runtime.handle({ need: '2643', file: null, view: { ...view(file, []), status: 'error' } });
  assert.deepEqual(h.runtime.needYou(), []);
  await h.handle([fact('c1', running())], { tickets: blocked() });
  assert.equal(h.runtime.needYou().length, 1);
  await h.runtime.handle({ need: '2643', file, view: { ...view(file, []), status: 'error' } });
  assert.deepEqual(h.runtime.needYou(), []);
});

test('发送结果分类：超时和断线算未知，其他错误算明确失败', () => {
  assert.equal(isUnknownOutcome(new DeadlineError('来源主机响应超时')), true);
  assert.equal(isUnknownOutcome(new Error('socket hang up')), true);
  assert.equal(isUnknownOutcome(new Error('Agent not found')), false);
});

test('「需要你」：不在线或冷却中时不记为已播报，之后再试', async () => {
  const h = harness({ announce: false });
  await h.handle([fact('c1', running())], { tickets: blocked() });
  assert.equal(h.runtime.needYou().length, 1, '没播报也进待办');
  assert.deepEqual(h.alerts(), {});
});

test('recoveredKeys：不认识的键保留', () => {
  const file = needFile();
  assert.deepEqual(recoveredKeys(view(file, []), { 'other:x': { firstAt: 'a', notifiedAt: 'b' } }, new Set(), new Set()), []);
});

test('待办汇总：「需要你」显示为新类型，并通过快照校验', async () => {
  const entries: NeedYouTodo[] = [{ need: '2643', needTitle: '任务概览', key: 'need-you:t1:root', text: '需要你：批准生产部署', ticketTitle: '契约', at: '2026-12-01T07:40:00.000Z', mainAgentId: 'main-1' }];
  const runtime = new TodoRuntime({
    now: () => T0,
    selfHost: async () => ({ id: SELF, name: '本机' }),
    hosts: async () => [{ id: SELF, name: '本机', online: true }],
    presence: async () => null,
    browser: async () => null,
    stalled: async () => null,
    needYou: async () => entries,
    remoteLocal: async () => { throw new Error('无'); },
    remoteAct: async () => { throw new Error('无'); },
    answerQuestion: async () => null,
  });
  const local = TodoLocalSnapshotSchema.parse(await runtime.local());
  assert.equal(local.items.length, 1);
  const item = local.items[0]!;
  assert.equal(item.type, 'need');
  assert.equal(item.label, '需要你');
  assert.equal(item.text, '需要你：批准生产部署（契约）');
  assert.equal(item.agentId, 'main-1');
  assert.equal(item.ageText, '已等 20 分钟');
});

test('模块：登记模块没运行时启动失败', () => {
  assert.throws(() => taskOverviewAlertsModule.register({
    services: { main: { taskOverviewRegistry: null } },
    machine: { section: () => ({ ok: true, value: {} }) },
  } as never), /taskOverview\.registry/);
  assert.equal(taskOverviewAlertsModule.defaultEnabled, true);
});
