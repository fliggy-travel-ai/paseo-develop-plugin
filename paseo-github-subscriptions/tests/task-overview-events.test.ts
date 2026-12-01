import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acceptanceEvent,
  appendEvents,
  diffTaskOverviewViews,
  eventsSince,
  makeEvent,
  reworkEvent,
  topologyEvent,
} from '../shared/task-overview-events.ts';
import { emptyTaskOverviewView } from '../shared/task-overview-derive.ts';
import { NOW, facts, iso, needFile, running, ticket, view } from './task-overview-fixture.ts';

const AT = new Date(NOW).toISOString();

test('事件比较：第一次推导不写事件，非 ok 视图不写事件', () => {
  const file = needFile([ticket('a', { sessions: ['s1'] })]);
  const current = view(file, [running('s1')]);
  assert.deepEqual(diffTaskOverviewViews(null, current, AT), []);
  const empty = emptyTaskOverviewView({ workspaceId: 'ws', status: 'error', message: '文件损坏', nowMs: NOW });
  assert.deepEqual(diffTaskOverviewViews(empty, current, AT), []);
});

test('事件比较：工单状态、阻塞、兜圈子、合并请求、阶段和会话变化', () => {
  const tickets = [
    ticket('be', { title: '后端', sessions: ['s1'], prUrl: 'https://github.com/example-org/harness/pull/7' }), // scan-allow
    ticket('mig', { title: '迁移', sessions: ['m1'] }),
    ticket('perf', { title: '压测', sessions: ['p1'] }),
  ];
  const prUrl = tickets[0]!.prUrl!;
  const before = view(needFile(tickets), [running('s1'), running('m1'), running('p1')], {
    prs: new Map([[prUrl, { url: prUrl, state: 'draft', checks: 'pending', reviewDecision: 'none', at: iso(5) }]]),
  });
  const after = view(needFile([
    { ...tickets[0]!, registered: { state: 'done', waitingOn: [], at: iso(1), by: 'agent_main' } },
    tickets[1]!,
    tickets[2]!,
  ]), [
    facts('s1', { status: 'closed' }),
    facts('m1', { pendingPermissions: [{ id: 'p', title: '写库' }], title: '迁移会话' }),
    running('p1', { failureStreak: { toolName: 'Bash', errorHash: 'h', count: 3, lastAt: iso(1) } }),
    running('n1', { labels: { need: '2643', role: 'module' }, title: '新会话' }),
  ], {
    workspaceTitle: '2643【验证中】比价页面',
    prs: new Map([[prUrl, { url: prUrl, state: 'merged', checks: 'success', reviewDecision: 'approved', at: iso(1) }]]),
  });
  const events = diffTaskOverviewViews(before, after, AT);
  const texts = events.map(event => `${event.kind}|${event.tone}|${event.text}`);
  assert.deepEqual(texts, [
    'stage.changed|info|需求进入阶段：验证中',
    'ticket.state|good|后端完成',
    'pr.merged|good|后端：合并请求已合并',
    'blocked.raised|bad|迁移变为被阻塞：需要你：批准迁移会话的权限请求',
    'loop.changed|bad|压测：疑似兜圈子，同名工具 Bash 连续失败 3 次，错误相同',
    'session.ended|info|后端：会话s1结束',
    'session.started|info|新会话开始',
  ]);
  assert.equal(new Set(events.map(event => event.id)).size, events.length);

  const back = diffTaskOverviewViews(after, view(needFile(tickets), [running('m1'), running('p1')]), AT);
  assert.ok(back.some(event => event.kind === 'blocked.cleared' && event.tone === 'good' && event.text === '迁移解除阻塞，变为进行中'));
  assert.ok(back.some(event => event.kind === 'loop.changed' && event.text === '压测：不再疑似兜圈子'));
});

test('会话工具写入的事件：退回、登记拓扑、验收轮次', () => {
  assert.equal(reworkEvent({ at: AT, from: '验证中', to: '开发中', note: '空数据没有提示', by: 'm' }).text, '从验证中退回开发中：空数据没有提示');
  assert.equal(topologyEvent({ at: AT, added: 3, removed: 1, total: 8, by: 'm' }).text, '主会话登记任务拓扑：共 8 项，新增 3 项，删除 1 项');
  const accepted = acceptanceEvent({ at: AT, ticket: 'fe', title: '前端', round: 1, result: 'returned', reason: '空数据没有提示', by: 'm' });
  assert.equal(accepted.text, '前端：验收录屏第 1 轮退回，空数据没有提示');
  assert.equal(accepted.tone, 'bad');
  assert.equal(acceptanceEvent({ at: AT, ticket: 'fe', title: '前端', round: 2, result: 'passed', by: 'm' }).tone, 'good');
});

test('事件保存：按编号去重、按时间排序、保留最近的上限条数、按时间读取', () => {
  const e = (minutesAgo: number, text: string) => makeEvent({ at: iso(minutesAgo), kind: 'ticket.state', tone: 'info', text, ticket: text });
  const merged = appendEvents([e(30, 'a'), e(20, 'b')], [e(20, 'b'), e(10, 'c'), e(5, 'd')], 3);
  assert.deepEqual(merged.map(event => event.text), ['b', 'c', 'd']);
  assert.deepEqual(eventsSince(merged, iso(15)).map(event => event.text), ['c', 'd']);
  assert.deepEqual(eventsSince(merged, undefined).map(event => event.text), ['b', 'c', 'd']);
});
