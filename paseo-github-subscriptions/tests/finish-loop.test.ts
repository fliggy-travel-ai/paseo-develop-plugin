import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginHookPayload } from '@getpaseo/plugin/server';
import type { PaseoAgentQueueState } from '@getpaseo/client';
import type { FetchAgentTimelinePayload } from '@getpaseo/client/internal/daemon-client';
import { archivedWake, ArchivedWakeAlerts } from '../server/modules/finish-loop/archived.ts';
import { appendSample, confirmed, readSample, WINDOW_MS, type Sample } from '../server/modules/finish-loop/detect.ts';
import { withdrawalCandidate } from '../server/modules/finish-loop/queue.ts';
import { finishLoopModule } from '../server/modules/finish-loop/index.ts';
import type { Context } from '../server/modules/types.ts';

const local = 'srv_fixture';
const date = new Date('2026-01-01T00:00:00Z');
const report = (sender = 'A', reply = '没有新进展', serverId = local, pending = true) =>
  `Agent ${sender} (会话) finished.\n\nServer: ${serverId}${pending ? '\n\nIt still has queued messages. You will be notified again when it settles, errors, or needs permission.' : ''}\n\n<agent-response>\n${reply}\n</agent-response>`;

type Entry = FetchAgentTimelinePayload['entries'][number];
function row(item: Entry['item']): Entry {
  return { provider: 'fixture', seqStart: 1, seqEnd: 1, sourceSeqRanges: [], collapsed: [], timestamp: date.toISOString(), turnId: 'fixture-turn', item };
}
function notice(text = report()): Entry {
  return row({ type: 'tool_call', name: 'agent_finished', callId: 'paseo-agent-message:fixture', status: 'completed', error: null, detail: { type: 'plain_text', text } });
}
const sample = (at: number, agentId: 'A' | 'B' = at % 2 ? 'A' : 'B'): Sample =>
  ({ agentId, peerId: agentId === 'A' ? 'B' : 'A', at, messageId: `msg-${at}`, reply: null, reportedReply: null });

test('完成回合只接受守护进程报告和当前轮回复', () => {
  const response = row({ type: 'assistant_message', text: '没有新进展。' });
  assert.deepEqual(readSample('B', local, 'fixture-turn', [notice(), response]), {
    agentId: 'B', peerId: 'A', messageId: 'fixture', at: date.valueOf(), reply: null, reportedReply: null,
  });
  assert.equal(readSample('B', local, 'fixture-turn', [notice(report('A', '—', 'srv_other')), response]), null);
  assert.equal(readSample('B', local, 'previous-turn', [notice(), response]), null);
  assert.equal(readSample('B', local, 'fixture-turn', [notice(), row({ type: 'user_message', text: '用户补充' }), response]), null);
  assert.equal(readSample('B', local, 'fixture-turn', [notice(), { ...notice(), item: { ...notice().item, name: 'shell' } } as Entry, response]), null);
});

test('四个双向来回才确认为空转，忽略重放与单向完成，并按窗口截断', () => {
  let samples: readonly Sample[] = [];
  for (let at = 0; at < 8; at++) {
    samples = appendSample(samples, sample(at));
    assert.strictEqual(appendSample(samples, sample(at)), samples);
    assert.equal(confirmed(samples), at === 7);
  }
  const oneDirection = Array.from({ length: 16 }, (_, at) => sample(at, 'A')).reduce<readonly Sample[]>(appendSample, []);
  assert.equal(confirmed(oneDirection), false);
  assert.equal(confirmed(appendSample(samples, sample(WINDOW_MS + 8))), false);
  assert.deepEqual(appendSample(samples, { ...sample(8), reportedReply: 'different' }), [{ ...sample(8), reportedReply: 'different' }]);
});

test('撤回仅命中当前排队的反向空转通知', () => {
  const address = { recipientId: 'B', senderId: 'A' };
  const queueItem: PaseoAgentQueueState['items'][number] = {
    id: 'reverse-report', seq: 1, enqueuedAt: date.toISOString(), text: report(),
    sender: { kind: 'agent_notification', agentId: 'A', serverId: local, event: 'finished' },
    held: false, state: 'queued',
  };
  const candidate = (...items: PaseoAgentQueueState['items']) => withdrawalCandidate({ items, held: false }, address, local, [sample(1)]);
  assert.equal(candidate(queueItem), 'reverse-report');
  assert.equal(candidate({ ...queueItem, state: 'dispatching' }), null);
  assert.equal(candidate({ ...queueItem, sender: { kind: 'agent_notification', agentId: 'B', serverId: local, event: 'finished' } }), null);
  assert.equal(candidate({ ...queueItem, text: report('A', '任务完成', local, false) }), null);
  assert.equal(candidate(queueItem, { ...queueItem, id: 'user-prompt', sender: { kind: 'user' } }), null);
});

test('归档唤醒只认本轮开头的宿主通知和归档时间', () => {
  const finished = notice();
  const permission = { ...finished, item: { ...finished.item, name: 'agent_needs_permission' } } as Entry;
  const afterArchive = new Date(date.valueOf() - 1000).toISOString();
  const beforeArchive = new Date(date.valueOf() + 1000).toISOString();
  const page = { entries: [finished], gap: false, hasOlder: false };
  assert.equal(archivedWake(page, 'fixture-turn', afterArchive), true);
  assert.equal(archivedWake({ ...page, entries: [permission] }, 'fixture-turn', afterArchive), true);
  assert.equal(archivedWake(page, 'earlier-turn', afterArchive), false);
  assert.equal(archivedWake(page, 'fixture-turn', beforeArchive), false);
  assert.equal(archivedWake({ ...page, gap: true }, 'fixture-turn', afterArchive), false);
  assert.equal(archivedWake({ ...page, hasOlder: true }, 'fixture-turn', afterArchive), false);
  const manual = row({ type: 'user_message', text: '手动续接' });
  assert.equal(archivedWake({ ...page, entries: [finished, manual] }, 'fixture-turn', afterArchive), false);
  const ordinary = { ...finished, item: { ...finished.item, callId: 'provider-call' } } as Entry;
  assert.equal(archivedWake({ ...page, entries: [ordinary] }, 'fixture-turn', afterArchive), false);
});

test('一次归档只告警一次，未知回执跨重载去重，再次归档可告警', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'archive-wake-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'archive-wake.json');
  const sent: string[] = [];
  const ports = { notify: async (_id: string, recipient: string) => {
    sent.push(recipient);
    assert.ok(Object.values(JSON.parse(await readFile(path, 'utf8'))).includes('started'));
    return 'unknown' as const;
  }, log: () => {} };
  const observe = (alerts: ArchivedWakeAlerts, timestamp: number) => alerts.observeTurn(
    'archived', 'fixture-turn', new Date(timestamp).toISOString(),
    { entries: [notice()], gap: false, hasOlder: false } as FetchAgentTimelinePayload, local,
  );
  const first = new ArchivedWakeAlerts(path, new AbortController().signal, ports);
  await observe(first, date.valueOf() - 2000);
  await observe(first, date.valueOf() - 2000);
  const reloaded = new ArchivedWakeAlerts(path, new AbortController().signal, ports);
  await observe(reloaded, date.valueOf() - 2000);
  assert.deepEqual(sent, ['archived']);
  await observe(reloaded, date.valueOf() - 1000);
  assert.deepEqual(sent, ['archived', 'archived']);
});

test('旧宿主的失败回合可告警，实时选中未归档的现任幕僚长', { timeout: 5000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'archive-wake-module-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  type Turn = PluginHookPayload<'agent.turn.after'>;
  let hook: ((event: Turn) => Promise<unknown>) | undefined;
  let recordRecipient!: (id: string) => void;
  const recipient = new Promise<string>(resolve => { recordRecipient = resolve; });
  const labels = { role: 'coordinator' };
  const workspaceId = 'chief-workspace';
  const archivedAt = new Date(date.valueOf() - 1000).toISOString();
  const previous = { id: 'former', labels, workspaceId, archivedAt, updatedAt: date.toISOString() };
  const successor = { id: 'current', labels, workspaceId, updatedAt: archivedAt };
  const page = (entries: unknown[]) => ({ entries, pageInfo: { hasMore: false } });
  const failures: unknown[] = [];
  const stop = finishLoopModule.register({
    stateDirectory: directory,
    services: { daemon: { ready: async () => ({
      client: {
        getLastServerInfoMessage: () => ({ serverId: local, features: {} }),
        fetchAgentTimeline: async () => ({ agent: previous, entries: [notice()], gap: false, hasOlder: false }),
      },
      paseo: {
        workspaces: { list: async () => page([{ id: workspaceId, labels: ['幕僚长'] }]) },
        agents: { list: async () => page([{ agent: previous }, { agent: successor }]),
          ref: (id: string) => ({ refresh: async () => ({ agent: id === successor.id ? successor : previous }), send: async (text: string) => {
            assert.match(text, /已归档会话被完成通知唤醒/);
            recordRecipient(id);
          } }),
        },
      },
    }) } },
    machine: { section: () => ({ ok: true, value: { target: { workspaceLabel: '幕僚长', agentLabels: labels } } }) },
    server: { addHook: (_name: string, handler: typeof hook) => { hook = handler; return () => { hook = undefined; }; } },
    alert: () => {},
    fail: (error: unknown) => failures.push(error),
  } as unknown as Context);
  try {
    await hook!({ agent: { id: previous.id }, turnId: 'fixture-turn', outcome: { kind: 'failed', error: { message: '夹具运行失败' } } } as Turn);
    assert.equal(await recipient, successor.id);
  } finally {
    await stop?.();
  }
  assert.deepEqual(failures, []);
  const state = JSON.parse(await readFile(join(directory, 'finish-loop', 'archived-wake-alerts.json'), 'utf8'));
  assert.deepEqual(state, { [JSON.stringify([previous.id, archivedAt])]: 'queued' });
});

const cases = [
  { name: '0.18.2 幕僚长正常', delivery: 'queued' },
  { name: '0.19.0 可以撤回', supported: true, delivery: 'queued' },
  { name: '0.19.0 有人工输入', supported: true, humanInput: true, delivery: 'queued' },
  { name: '0.18.2 幕僚长在空转中', chief: 'in-loop', delivery: 'webhook-accepted' },
  { name: '找不到幕僚长', chief: 'missing', delivery: 'webhook-accepted' },
  { name: '幕僚长通道不可用', chief: 'unavailable', delivery: 'webhook-accepted' },
  { name: 'Webhook 拒绝请求', chief: 'in-loop', webhookStatus: 500, delivery: 'webhook-unconfirmed' },
  { name: 'Webhook 凭据不可用', chief: 'in-loop', webhookConfigured: false, delivery: 'webhook-unavailable' },
  { name: '幕僚长发送结果未知', chief: 'unknown', delivery: 'unknown' },
] as const;

for (const entry of cases) {
  const { name, delivery } = entry;
  const supported = 'supported' in entry && entry.supported;
  const humanInput = 'humanInput' in entry && entry.humanInput;
  const chief = 'chief' in entry ? entry.chief : 'normal';
  const webhookStatus = 'webhookStatus' in entry ? entry.webhookStatus : 200;
  test(`模块每起事件只告警一次：${name}`, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'finish-loop-test-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    type Turn = PluginHookPayload<'agent.turn.after'>;
    let hook: ((event: Turn) => Promise<unknown>) | undefined;
    let alert: (() => string | null) | undefined;
    let finished = 0;
    const sends: Array<[string, string]> = [];
    const withdrawals: Array<[string, string]> = [];
    const failures: unknown[] = [];
    const requests: Array<{
      id: string | undefined;
      auth: string | undefined;
      payload: { event: string; needsUser: boolean; correlationKey: string; data: { outcome: { error: { message: string } } } };
    }> = [];
    const webhook = createServer(async (req, res) => {
      let body = '';
      for await (const part of req) body += part;
      requests.push({ id: req.headers['idempotency-key'] as string | undefined, auth: req.headers['x-fixture-auth'] as string | undefined, payload: JSON.parse(body) });
      res.writeHead(webhookStatus).end();
    });
    const urlEnv = 'FINISH_LOOP_FIXTURE_URL';
    const authEnv = 'FINISH_LOOP_FIXTURE_AUTH';
    const savedEnv = [process.env[urlEnv], process.env[authEnv]];
    webhook.listen(0, '127.0.0.1');
    await once(webhook, 'listening');
    process.env[urlEnv] = `http://127.0.0.1:${(webhook.address() as { port: number }).port}`; // scan-allow 回环测试服务
    process.env[authEnv] = 'X-Fixture-Auth: fixture';
    t.after(async () => {
      for (const [index, key] of [urlEnv, authEnv].entries()) {
        if (savedEnv[index] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[index];
      }
      webhook.closeAllConnections();
      await new Promise<void>(resolve => webhook.close(() => resolve()));
    });
    const subscriptions = new Map<string, (value: PaseoAgentQueueState) => void>();
    const after = new Map<string, Entry[]>();
    const item = (id: string, sender: string): PaseoAgentQueueState['items'][number] => ({
      id, seq: 1, enqueuedAt: new Date().toISOString(), text: report(sender),
      sender: { kind: 'agent_notification', event: 'finished', agentId: sender, serverId: local }, held: false, state: 'queued',
    });
    const target = { workspaceLabel: '幕僚长', agentLabels: { role: 'coordinator' } };
    const page = (entries: unknown[]) => ({ entries, pageInfo: { hasMore: false } });
    const coordinator = (id: string) => ({ id, labels: target.agentLabels, workspaceId: 'chief-workspace',
      createdAt: id === 'chief' ? '2026-12-02T00:00:00Z' : '2026-12-01T00:00:00Z' });
    const paseo = {
      workspaces: { list: async () => {
        if (chief === 'unavailable') throw Error('读取失败');
        return page([{ id: 'chief-workspace', labels: ['幕僚长'] }]);
      } },
      agents: {
        list: async () => {
          const ids = chief === 'missing' ? [] : chief === 'in-loop' ? ['A'] : ['A', 'chief'];
          return page(ids.map(id => ({ agent: coordinator(id) })));
        },
        ref: (id: string) => ({
          refresh: async () => ({ agent: coordinator(id) }),
          send: async (text: string) => {
            sends.push([id, text]);
            if (chief === 'unknown') throw Error('发送结果未知');
          },
          queue: {
            subscribe: (callback: (value: PaseoAgentQueueState) => void) => { subscriptions.set(id, callback); return () => subscriptions.delete(id); },
            list: async () => ({ held: false, items: id === 'B' ? [item('next', 'A')] : [] }),
            withdraw: async (messageId: string) => { withdrawals.push([id, messageId]); return { withdrawn: true }; },
          },
        }),
      },
    };
    const client = {
      getLastServerInfoMessage: () => ({ serverId: local, features: { agentMessageQueue: supported } }),
      fetchAgentTimeline: async (id: string, options: { limit: number }) => {
        if (options.limit === 12 && humanInput) return {
          entries: [row({ type: 'user_message', text: '处理新任务' })],
          agent: { status: 'running', activeTurn: { turnId: 'fixture-turn' } },
        };
        finished++;
        return { entries: after.get(id), agent: { status: 'idle' } };
      },
      fetchAgent: async (id: string) => ({ agent: { id, labels: id === 'B' ? { 'paseo.parent-agent-id': 'A' } : {} } }),
    };
    const stop = finishLoopModule.register({
      stateDirectory: directory,
      services: { daemon: { ready: async () => ({ paseo, client }) } },
      machine: { section: () => ({
        ok: true, value: { target, webhook: 'webhookConfigured' in entry ? undefined : { urlEnv, authEnv } },
      }) },
      server: { addHook: (_name: string, handler: typeof hook) => { hook = handler; return () => { hook = undefined; }; } },
      alert: (read: typeof alert) => { alert = read; },
      fail: (error: unknown) => failures.push(error),
    } as unknown as Context);
    const until = async (done: () => boolean) => {
      for (let attempt = 0; attempt < 200; attempt++) {
        if (done()) return;
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      assert.fail('模块处理超时');
    };
    try {
      for (let index = 1; index <= 10; index++) {
        const id = index % 2 ? 'A' : 'B';
        const peer = id === 'A' ? 'B' : 'A';
        const turnId = `turn-${index}`;
        const message = `notice-${index}`;
        subscriptions.get(id)?.({ held: false, items: [item(message, peer)] });
        const notification = notice(report(peer));
        assert.equal(notification.item.type, 'tool_call');
        if (notification.item.type !== 'tool_call') throw Error('测试夹具缺少报告');
        after.set(id, [
          { ...notification, turnId, timestamp: new Date().toISOString(), item: { ...notification.item, callId: `paseo-agent-message:${message}` } },
          { ...row({ type: 'assistant_message', text: '没有新进展' }), turnId, timestamp: new Date().toISOString() },
        ]);
        await hook!({ agent: { id }, turnId, outcome: { kind: 'completed' } } as Turn);
        await until(() => finished >= index);
        if (index === 8) await until(() => !!alert?.() && !alert?.()?.includes('发送结果待确认'));
      }
      await stop?.();
      const saved = JSON.parse(await readFile(join(directory, 'finish-loop', 'incidents.json'), 'utf8')).incidents;
      assert.equal(saved.length, 1);
      assert.deepEqual(failures, []);
      assert.equal(saved[0].delivery, delivery);
      assert.deepEqual(sends.map(([id]) => id), delivery === 'queued' || delivery === 'unknown' ? ['chief'] : []);
      assert.equal(requests.length, delivery === 'webhook-accepted' || delivery === 'webhook-unconfirmed' ? 1 : 0);
      const request = requests[0];
      if (request) {
        assert.equal(request.id, saved[0].id);
        assert.equal(request.auth, 'fixture');
        assert.equal(request.payload.event, 'error');
        assert.equal(request.payload.needsUser, true);
        assert.equal(request.payload.correlationKey, saved[0].id);
      }
      const line = sends[0]?.[1] ?? request?.payload.data.outcome.error.message;
      if (line) {
        assert.match(line, /会话 B ↔ A.*来回 4 轮/);
        assert.equal(line.split('\n').length, 1);
        assert.ok(alert?.()?.startsWith(line), '控制台与实际告警使用同一行');
      }
      if (delivery === 'webhook-accepted') assert.match(alert?.() ?? '', /Webhook 已接受告警/);
      if (delivery === 'webhook-unconfirmed' || delivery === 'webhook-unavailable') assert.match(alert?.() ?? '', /已保留控制台告警/);
      assert.deepEqual(withdrawals, supported && !humanInput ? [['B', 'next']] : []);
      assert.equal(saved[0].withdrawal, supported && !humanInput ? 'withdrawn' : undefined);
    } finally {
      await stop?.();
    }
  });
}
