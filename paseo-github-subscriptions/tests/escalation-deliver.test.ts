import test from 'node:test';
import assert from 'node:assert/strict';
import { createSender, noticeRecord } from '../server/modules/answer-escalation/deliver.ts';
import type { Notice } from '../server/notify/engine.ts';
import type { ClosedReason, EscalationRecord } from '../server/modules/answer-escalation/records.ts';
import { Engine, emptyState } from '../server/notify/engine.ts';

const notice = (extra: Partial<Notice> = {}): Notice => ({
  id: 'n1', key: 'k1', event: 'asked', agentId: 'main', hostId: 'macmini', machine: 'macmini', workspaceId: 'wks', title: '订单开发', provider: 'claude',
  permissionId: 'p', firstSeenAt: '2026-11-08T10:00:00.000Z', answeredBy: null, provenance: 'not_applicable',
  questionSummary: { text: '是否合并？', questions: [], options: [], recommended: [] }, needsUser: false, wake: 'immediate', coalesceWindowSeconds: 60,
  at: Date.parse('2026-11-08T10:00:00.000Z'), data: {}, ...extra,
});
function fixture() {
  const state = { mains: new Set(['main']), suppress: false, postError: null as unknown, posts: [] as Notice[], audits: [] as Record<string, unknown>[], records: [] as EscalationRecord[], closed: new Map<string, ClosedReason>(), delivered: 0, failed: [] as unknown[] };
  const send = createSender({
    audit: async entry => { state.audits.push(entry); },
    isMain: id => state.mains.has(id),
    prefilter: async () => state.suppress,
    credentials: async () => ({ url: 'http://127.0.0.1:1/hook', auth: 'X-Test: test-secret' }),
    post: async item => { if (state.postError) throw state.postError; state.posts.push(item); return { httpStatus: 202 }; },
    records: { upsert: record => { state.records.push(record); }, closedReason: id => state.closed.get(id) ?? null },
    onDelivered: () => { state.delivered++; },
    onFailed: (_credentials, error) => { state.failed.push(error); },
    now: () => Date.parse('2026-11-08T10:01:00.000Z'),
  });
  return { state, send };
}

test('影子模式已删除：投递总是读凭据并发送', async () => {
  const { state, send } = fixture();
  await send(notice());
  assert.equal(state.posts.length, 1);
  assert.equal(state.audits.some(a => a.phase === 'recorded-shadow'), false);
  assert.equal(state.records[0]!.delivery, 'live');
});

test('实际发送：送到 webhook，审计记录状态码，页面记录为已送达', async () => {
  const { state, send } = fixture();
  await send(notice());
  assert.equal(state.posts.length, 1);
  const delivered = state.audits.find(a => a.phase === 'delivered')!;
  assert.equal(delivered.httpStatus, 202);
  assert.equal(delivered.channel, 'grok-webhook');
  assert.equal(state.records[0]!.status, 'delivered');
  assert.equal(state.records[0]!.questionText, '是否合并？');
});

test('发送失败：页面记录为失败并继续抛出，让引擎重试；重试成功后更新同一条记录', async () => {
  const { state, send } = fixture();
  state.postError = Object.assign(new Error('Webhook HTTP 502'), { httpStatus: 502 });
  await assert.rejects(send(notice()), /502/);
  assert.equal(state.records.at(-1)!.status, 'failed');
  state.postError = null;
  await send(notice());
  assert.deepEqual(state.records.map(r => [r.id, r.status]), [['n1', 'failed'], ['n1', 'delivered']]);
});

test('已不是主会话的事件（置顶被取消）只记录，不发送', async () => {
  const { state, send } = fixture();
  state.mains.clear();
  await assert.rejects(send(notice()), (e: any) => e.suppressed === true);
  assert.deepEqual(state.posts, []);
});

test('新建项目和工作区没有会话，也能发送', async () => {
  const { state, send } = fixture();
  await send(notice({ event: 'new_project', agentId: '', title: '新项目' }));
  assert.equal(state.posts.length, 1);
});

test('子会话完结通知只记录；预筛要求过滤时不发送并记审计', async () => {
  const { state, send } = fixture();
  await assert.rejects(send(notice({ event: 'subagent_done' })), (e: any) => e.suppressed === true);
  state.suppress = true;
  await send(notice({ id: 'n2' }));
  assert.deepEqual(state.posts, []);
  assert.ok(state.audits.some(a => a.phase === 'prefilter-suppressed'));
});

test('页面记录：提问显示问题文字，其他事件显示事件名和标题', () => {
  const now = () => Date.parse('2026-11-08T10:01:00.000Z');
  assert.equal(noticeRecord(notice(), 'live', 'delivered', now).summary, '提问：是否合并？');
  const project = noticeRecord(notice({ event: 'new_project', agentId: '', title: '新项目', questionSummary: { text: '', questions: [], options: [], recommended: [] } }), 'shadow', 'recorded-shadow', now);
  assert.equal(project.summary, '新项目：新项目');
  assert.equal(project.agentId, '');
});

test('页面记录带来源请求编号：单条取自身请求，合并通知取全部提问成员并去重', () => {
  assert.deepEqual(noticeRecord(notice({ requestId: 'p' }), 'live', 'delivered').requests, [{ agentId: 'main', requestId: 'p' }]);
  const group = notice({ requestId: 'p1', events: [notice({ id: 'a', requestId: 'p1' }), notice({ id: 'b', agentId: 'x', requestId: 'p2' }), notice({ id: 'c', event: 'new_project', agentId: '', requestId: undefined, permissionId: null })] });
  assert.deepEqual(noticeRecord(group, 'live', 'delivered').requests, [{ agentId: 'main', requestId: 'p1' }, { agentId: 'x', requestId: 'p2' }]);
  assert.equal(noticeRecord(notice({ event: 'error', requestId: undefined, permissionId: null }), 'live', 'delivered').requests, undefined);
});

test('合并的出错通知：页面记录保存全部出错成员的会话编号', () => {
  const group = notice({ event: 'error', requestId: undefined, permissionId: null, events: [
    notice({ id: 'a', event: 'error', agentId: 'a', requestId: undefined }), notice({ id: 'b', event: 'error', agentId: 'b', requestId: undefined }),
    notice({ id: 'a2', event: 'error', agentId: 'a', requestId: undefined }), notice({ id: 'p', event: 'new_project', agentId: '', requestId: undefined }),
  ] });
  assert.deepEqual(noticeRecord(group, 'live', 'delivered').sessions, [{ agentId: 'a' }, { agentId: 'b' }]);
  assert.equal(noticeRecord(notice({ event: 'asked', requestId: 'p' }), 'live', 'delivered').sessions, undefined);
});

test('投递结果报告给连续失败计数：POST 失败记一次失败，成功记一次成功；读不到凭据不算投递失败', async () => {
  const { state, send } = fixture();
  state.postError = Object.assign(new Error('Webhook HTTP 401'), { httpStatus: 401 });
  await assert.rejects(send(notice()), /401/);
  assert.equal((state.failed[0] as { httpStatus: number }).httpStatus, 401);
  state.postError = null;
  await send(notice());
  assert.equal(state.delivered, 1);
  const noCredentials = createSender({
    audit: async () => {}, isMain: () => true, prefilter: async () => false,
    credentials: async () => { throw new Error('没有配置 webhook'); },
    post: async () => ({ httpStatus: 202 }),
    records: { upsert: () => {}, closedReason: () => null },
    onFailed: () => { state.failed.push('credentials'); },
  });
  await assert.rejects(noCredentials(notice()), /没有配置/);
  assert.equal(state.failed.length, 1);
});

test('升级记录已结束：重试时不再发送，抛出只记录错误并带 outbox-closed 和结束原因', async () => {
  const { state, send } = fixture();
  state.closed.set('n1', 'session-archived');
  await assert.rejects(send(notice()), (e: any) => e.suppressed === true && e.phase === 'outbox-closed' && e.reason === 'session-archived');
  assert.deepEqual(state.posts, []);
  assert.deepEqual(state.records, []);
  assert.deepEqual(state.audits, [], '没有发送，不写 delivery-attempt');
});

test('引擎：首次投递失败，会话归档后记录结束，下一次重试丢弃事件并写 outbox-closed 审计，不再重试', async () => {
  const { state, send } = fixture();
  const audits: Record<string, unknown>[] = [];
  const at = Date.parse('2026-11-08T10:00:00.000Z');
  const engine = new Engine({ hostId: 'macmini', machine: 'macmini', delivery: 'live', mains: ['main'], children: {} }, emptyState(), async () => {}, send, async () => true, async entry => { audits.push(entry); });
  state.postError = Object.assign(new Error('Webhook HTTP 401'), { httpStatus: 401 });
  await engine.enqueue('error', 'main', {}, 'err-1', undefined, undefined, at);
  await engine.tick(at);
  assert.equal(engine.state.outbox.length, 1);
  assert.equal(engine.state.outbox[0]!.attempts, 1);
  const id = engine.state.outbox[0]!.notice.id;
  state.closed.set(id, 'session-archived');
  await engine.tick(at + 600_000);
  assert.equal(engine.state.outbox.length, 0);
  assert.equal(state.posts.length, 0);
  const drop = audits.find(a => a.phase === 'outbox-closed')!;
  assert.deepEqual({ key: drop.key, event: drop.event, reason: drop.reason, attempts: drop.attempts, eventId: drop.eventId }, { key: 'err-1', event: 'error', reason: 'session-archived', attempts: 1, eventId: id });
  assert.equal(audits.some(a => a.phase === 'recorded-only'), false);
  assert.equal(audits.filter(a => a.phase === 'delivery-attempt').length, 0, '归档后的重试不写投递尝试');
  assert.notEqual(engine.state.seen['err-1'], undefined);
  await engine.tick(at + 1_200_000);
  assert.equal(audits.filter(a => a.phase === 'outbox-closed').length, 1);
});
