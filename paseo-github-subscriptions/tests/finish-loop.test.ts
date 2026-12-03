import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginHookPayload } from '@getpaseo/plugin/server';
import type { PaseoAgentQueueState } from '@getpaseo/client';
import type { FetchAgentTimelinePayload } from '@getpaseo/client/internal/daemon-client';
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

for (const { supported, humanInput } of [{ supported: false, humanInput: false }, { supported: true, humanInput: false }, { supported: true, humanInput: true }]) {
  test(`模块每起事件只向幕僚长告警一次，队列能力 ${supported}，有人工输入 ${humanInput}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'finish-loop-test-'));
    type Turn = PluginHookPayload<'agent.turn.after'>;
    let hook: ((event: Turn) => Promise<unknown>) | undefined;
    let alert: (() => string | null) | undefined;
    let finished = 0;
    const sends: Array<[string, string]> = [];
    const withdrawals: Array<[string, string]> = [];
    const failures: unknown[] = [];
    const subscriptions = new Map<string, (value: PaseoAgentQueueState) => void>();
    const after = new Map<string, Entry[]>();
    const item = (id: string, sender: string): PaseoAgentQueueState['items'][number] => ({
      id, seq: 1, enqueuedAt: new Date().toISOString(), text: report(sender),
      sender: { kind: 'agent_notification', event: 'finished', agentId: sender, serverId: local }, held: false, state: 'queued',
    });
    const target = { workspaceLabel: '幕僚长', agentLabels: { role: 'coordinator' } };
    const page = (entries: unknown[]) => ({ entries, pageInfo: { hasMore: false } });
    const paseo = {
      workspaces: { list: async () => page([{ id: 'chief-workspace', labels: ['幕僚长'] }]) },
      agents: {
        list: async () => page(['A', 'chief'].map(id => ({ agent: { id, labels: target.agentLabels, workspaceId: 'chief-workspace' } }))),
        ref: (id: string) => ({
          send: async (text: string) => { sends.push([id, text]); },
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
      machine: { section: () => ({ ok: true, value: { target } }) },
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
        if (index === 8) await until(() => sends.length === 1);
      }
      await stop?.();
      const saved = JSON.parse(await readFile(join(directory, 'finish-loop', 'incidents.json'), 'utf8')).incidents;
      assert.equal(saved.length, 1);
      assert.deepEqual(failures, []);
      assert.deepEqual(sends.map(([id]) => id), ['chief']);
      assert.match(sends[0]![1], /会话 B ↔ A.*来回 4 轮/);
      assert.equal(sends[0]![1].split('\n').length, 1);
      assert.match(alert?.() ?? '', /已提交幕僚长队列/);
      assert.deepEqual(withdrawals, supported && !humanInput ? [['B', 'next']] : []);
      assert.equal(saved[0].withdrawal, supported && !humanInput ? 'withdrawn' : undefined);
    } finally {
      await stop?.();
      await rm(directory, { recursive: true, force: true });
    }
  });
}
