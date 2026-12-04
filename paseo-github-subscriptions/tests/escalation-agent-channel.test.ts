import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentChannelError, agentMessage, createAgentChannel, resolveTarget, withoutSelf, type AgentChannelHost, type TargetAgent, type TargetWorkspace } from '../server/modules/answer-escalation/agent-channel.ts';
import { EscalationTargetAlerts } from '../server/modules/answer-escalation/target-alerts.ts';
import { DEFAULT_ESCALATION_TARGET, EscalationSectionSchema } from '../server/modules/answer-escalation/config.ts';
import { createSender } from '../server/modules/answer-escalation/deliver.ts';
import { webhookPayload } from '../server/modules/answer-escalation/webhook.ts';
import { DeliveryHealth, deliveryFailureOf } from '../server/modules/answer-escalation/delivery-health.ts';
import { EscalationRuntime } from '../server/modules/answer-escalation/runtime.ts';
import { Engine, emptyState, type Notice } from '../server/notify/engine.ts';
import { sessionMessage } from '../server/notify/session-message.ts';

const notice = (extra: Partial<Notice> = {}): Notice => ({
  id: 'n1', key: 'k1', event: 'asked', agentId: 'main', hostId: 'macbook', machine: 'macbook', workspaceId: 'wks', title: '订单开发', provider: 'claude',
  permissionId: 'p', requestId: 'p', firstSeenAt: '2026-12-02T03:00:00.000Z', answeredBy: null, provenance: 'not_applicable',
  questionSummary: { text: '是否合并到 master？', questions: [], options: [], recommended: [] }, needsUser: true, wake: 'immediate', coalesceWindowSeconds: 60,
  at: Date.parse('2026-12-02T03:00:00.000Z'), data: {}, ...extra,
});

const workspaces: TargetWorkspace[] = [
  { id: 'w-chief', labels: ['幕僚长'] },
  { id: 'w-old', labels: ['幕僚长'], archivedAt: '2026-11-30T00:00:00.000Z' },
  { id: 'w-main', labels: ['主会话'] },
];
const agents: TargetAgent[] = [
  { id: 'chief-old', workspaceId: 'w-chief', labels: { role: 'coordinator' }, createdAt: '2026-12-01T00:00:00.000Z' },
  { id: 'chief-new', workspaceId: 'w-chief', labels: { role: 'coordinator' }, createdAt: '2026-12-02T00:00:00.000Z' },
  { id: 'chief-archived', workspaceId: 'w-chief', labels: { role: 'coordinator' }, createdAt: '2026-12-03T00:00:00.000Z', archivedAt: '2026-12-03T00:00:00.000Z' },
  { id: 'chief-in-archived-workspace', workspaceId: 'w-old', labels: { role: 'coordinator' }, createdAt: '2026-12-04T00:00:00.000Z' },
  { id: 'helper', workspaceId: 'w-chief', labels: { role: 'module' }, createdAt: '2026-12-05T00:00:00.000Z' },
  { id: 'main', workspaceId: 'w-main', labels: { role: 'coordinator' }, createdAt: '2026-12-06T00:00:00.000Z' },
];

function fakeHost(overrides: Partial<AgentChannelHost> = {}) {
  const sent: Array<{ agentId: string; text: string; messageId: string }> = [];
  const state = { closed: 0, labels: null as Record<string, string> | null };
  const host: AgentChannelHost = {
    workspaces: async () => workspaces,
    agents: async labels => { state.labels = labels; return agents.filter(a => Object.entries(labels).every(([k, v]) => a.labels?.[k] === v)); },
    readAgent: async id => agents.find(agent => agent.id === id) ?? null,
    send: async (agentId, text, messageId) => { sent.push({ agentId, text, messageId }); },
    close: async () => { state.closed++; },
    ...overrides,
  };
  return { host, sent, state };
}

test('配置：默认仍走 webhook（改动前的行为），目标默认是“幕僚长”工作区中 role=coordinator 的会话', () => {
  const parsed = EscalationSectionSchema.parse({});
  assert.equal(parsed.channel, 'webhook');
  assert.deepEqual(parsed.target, DEFAULT_ESCALATION_TARGET);
  const remote = EscalationSectionSchema.parse({ channel: 'paseo-agent', target: { serverId: 'srv_target' } });
  assert.deepEqual(remote.target, { workspaceLabel: '幕僚长', agentLabels: { role: 'coordinator' }, serverId: 'srv_target' });
  assert.throws(() => EscalationSectionSchema.parse({ channel: 'grok' }));
  assert.deepEqual(EscalationSectionSchema.parse({ target: { workspaceLabel: '协调值班' } }).target, {
    workspaceLabel: '协调值班', agentLabels: { role: 'coordinator' },
  });
});

test('找目标：只取幕僚长工作区中未归档的 coordinator，创建时间相同按编号排序', async () => {
  const first = agents[1]!;
  const second = { ...first, id: 'last' };
  const wrongWorkspace = { ...agents[0]!, workspaceId: 'w-main' };
  const archived = agents[2]!;
  const host = fakeHost({
    agents: async () => [second, wrongWorkspace, archived, first],
    readAgent: async id => id === second.id ? second : first,
  }).host;
  assert.equal((await resolveTarget(host, DEFAULT_ESCALATION_TARGET))?.id, first.id);
  assert.equal(await resolveTarget(fakeHost({ workspaces: async () => [] }).host, DEFAULT_ESCALATION_TARGET), null);
});

test('自定义目标标签参与宿主筛选、最新候选选择和投递前重读', async () => {
  const configured = { workspaceLabel: '协调值班', agentLabels: { role: 'dispatcher', shift: 'primary' }, serverId: 'srv_target' };
  const { target } = EscalationSectionSchema.parse({ target: configured });
  assert.deepEqual(target, configured);
  const current = { ...agents[1]!, id: 'on-call', workspaceId: 'on-call-workspace', labels: target.agentLabels };
  const older = { ...current, id: 'previous-on-call', createdAt: '2026-12-01T00:00:00.000Z' };
  const latest = { ...current, id: 'changed-shift', createdAt: '2026-12-04T00:00:00.000Z' };
  const disqualified = { ...latest, id: 'backup', labels: { ...target.agentLabels, shift: 'backup' } };
  const fake = fakeHost({
    workspaces: async () => [...workspaces, { id: current.workspaceId, labels: [target.workspaceLabel] }],
    agents: async labels => {
      assert.deepEqual(labels, configured.agentLabels);
      return [agents[1]!, older, latest, disqualified, current];
    },
    readAgent: async id => id === latest.id ? { ...latest, labels: disqualified.labels } :
      [older, current].find(agent => agent.id === id) ?? null,
  });
  const send = createAgentChannel({ target, open: async id => {
    assert.equal(id, configured.serverId);
    return fake.host;
  } });
  assert.equal((await send(notice())).agentId, current.id);
  assert.deepEqual(fake.sent.map(item => item.agentId), [current.id]);
});

test('列表读完后若最新候选已归档，投给重读后仍有效的候选', async () => {
  const previous = agents[0]!;
  const successor = agents[1]!;
  const reads: string[] = [];
  const fake = fakeHost({
    agents: async () => [previous, successor],
    readAgent: async id => {
      reads.push(id);
      return id === successor.id ? { ...successor, archivedAt: '2026-12-03T00:00:00.000Z' } : previous;
    },
  });
  const send = createAgentChannel({ target: DEFAULT_ESCALATION_TARGET, open: async () => fake.host });
  await send(notice());
  assert.deepEqual(reads, [successor.id, previous.id]);
  assert.deepEqual(fake.sent.map(item => item.agentId), [previous.id]);
});

test('同一事件一行正文，合并成员各自保留可执行字段', () => {
  const text = agentMessage(notice(), id => id === 'main' ? '2702' : null, 'srv_local');
  const [first, ...metadata] = text.split('\n');
  assert.match(first!, /^【升级通知】提问 · 「订单开发」 · 需求 #2702 · macbook · 是否合并到 master？ · 请/);
  assert.ok(metadata.includes('agentId=main'));
  assert.ok(metadata.includes('serverId=srv_local'));
  assert.ok(metadata.includes('requestId=p'));
  assert.ok(metadata.includes('correlationKey=k1'));
  assert.doesNotMatch(text, /结构化负载|schemaVersion|paseo_agent_id/);
  const merged = agentMessage(notice({ events: [notice({ key: 'q:a', requestId: 'a', permissionId: 'a' }), notice({ key: 'e:b', event: 'error', title: '支付开发', questionSummary: undefined })] }));
  const [header, firstEvent, secondEvent] = merged.split('\n\n');
  assert.equal(header, '【升级通知】合并 2 条');
  assert.match(firstEvent!, /requestId=a[\s\S]*correlationKey=q:a$/);
  assert.match(secondEvent!, /^错误 · 「支付开发」[\s\S]*correlationKey=e:b$/);
  assert.doesNotMatch(secondEvent!, /requestId=/);
});

test('不发给自己：来源是幕僚长会话时返回 null；合并通知去掉幕僚长自己的成员', () => {
  assert.equal(withoutSelf(notice({ agentId: 'chief-new' }), 'chief-new'), null);
  assert.equal(withoutSelf(notice(), 'chief-new')?.agentId, 'main');
  const merged = notice({ events: [notice({ id: 'a', agentId: 'chief-new' }), notice({ id: 'b', agentId: 'main' }), notice({ id: 'c', agentId: 'other' })] });
  const kept = withoutSelf(merged, 'chief-new')!;
  assert.deepEqual(kept.events!.map(e => e.agentId), ['main', 'other']);
  assert.equal(kept.id, 'n1');
  assert.equal(withoutSelf(notice({ events: [notice({ id: 'a', agentId: 'chief-new' })] }), 'chief-new'), null);
});

test('通道：发给创建时间最新的幕僚长会话，messageId 为通知编号，按会话标签过滤，用完关闭连接', async () => {
  const fake = fakeHost();
  const opened: Array<string | undefined> = [];
  const send = createAgentChannel({ target: { ...DEFAULT_ESCALATION_TARGET, serverId: 'srv_target' }, open: async id => { opened.push(id); return fake.host; } });
  assert.deepEqual(await send(notice()), { agentId: 'chief-new', serverId: 'srv_target', title: null });
  assert.deepEqual(opened, ['srv_target']);
  assert.equal(fake.sent.length, 1);
  assert.equal(fake.sent[0]!.agentId, 'chief-new');
  assert.equal(fake.sent[0]!.messageId, 'n1');
  assert.deepEqual(fake.state.labels, { role: 'coordinator' });
  assert.equal(fake.state.closed, 1);
});

test('通道：找不到目标、连不上主机、读列表失败都是已知没有发送；发送报错是结果未知；来源是自己只记录', async () => {
  const missing = createAgentChannel({ target: DEFAULT_ESCALATION_TARGET, open: async () => fakeHost({ agents: async () => [] }).host });
  await assert.rejects(missing(notice()), (e: unknown) => e instanceof AgentChannelError && e.agentFailure === 'target-missing' && !e.unknown);
  const offline = createAgentChannel({ target: DEFAULT_ESCALATION_TARGET, open: async () => { throw new Error('route failed'); } });
  await assert.rejects(offline(notice()), (e: unknown) => e instanceof AgentChannelError && e.agentFailure === 'send-failed' && !e.unknown);
  const broken = fakeHost({ workspaces: async () => { throw new Error('timeout'); } });
  await assert.rejects(createAgentChannel({ target: DEFAULT_ESCALATION_TARGET, open: async () => broken.host })(notice()), (e: unknown) => e instanceof AgentChannelError && !e.unknown);
  assert.equal(broken.state.closed, 1);
  const failing = fakeHost({ send: async () => { throw new Error('SEND_FAILED'); } });
  await assert.rejects(createAgentChannel({ target: DEFAULT_ESCALATION_TARGET, open: async () => failing.host })(notice()), (e: unknown) => e instanceof AgentChannelError && e.agentFailure === 'send-failed' && e.unknown);
  const self = fakeHost();
  await assert.rejects(createAgentChannel({ target: DEFAULT_ESCALATION_TARGET, open: async () => self.host })(notice({ agentId: 'chief-new' })), (e: any) => e.suppressed === true);
  assert.equal(self.sent.length, 0);
});

test('告警文案：幕僚长会话通道写通用原因；webhook 文案不变', () => {
  const h = new DeliveryHealth(() => {});
  for (let i = 0; i < 3; i++) h.failed('paseo-agent', deliveryFailureOf(new AgentChannelError('x', 'target-missing')));
  assert.equal(h.alert(), '升级通知已连续 3 次投递失败（最近一次：找不到幕僚长会话）');
  h.failed('paseo-agent', deliveryFailureOf(new AgentChannelError('x', 'send-failed', true)));
  assert.equal(h.alert(), '升级通知已连续 4 次投递失败（最近一次：发给幕僚长会话失败）');
});

function senderFixture(channel: (n: Notice) => Promise<{ agentId: string; serverId: string | null; title: string | null }>) {
  const state = { audits: [] as Record<string, unknown>[], records: [] as Array<{ id: string; status: string }>, failed: [] as Array<[string, unknown]>, delivered: 0, posts: 0 };
  const send = createSender({
    audit: async entry => { state.audits.push(entry); },
    isMain: () => true,
    prefilter: async () => false,
    credentials: async () => { throw new Error('不应读取 webhook 凭据'); },
    post: async () => { state.posts++; return { httpStatus: 202 }; },
    records: { upsert: record => { state.records.push({ id: record.id, status: record.status }); }, closedReason: () => null },
    agentChannel: channel,
    onDelivered: () => { state.delivered++; },
    onFailed: (fingerprint, error) => { state.failed.push([fingerprint, error]); },
  });
  return { state, send };
}

test('投递：paseo-agent 通道不读 webhook 凭据，送达后审计记目标会话；失败计入告警并按原规则重试', async () => {
  const ok = senderFixture(async () => ({ agentId: 'chief-new', serverId: 'srv_target', title: '幕僚长' }));
  await ok.send(notice());
  assert.equal(ok.state.posts, 0);
  assert.equal(ok.state.delivered, 1);
  const delivered = ok.state.audits.find(a => a.phase === 'delivered')!;
  assert.equal(delivered.channel, 'paseo-agent');
  assert.equal(delivered.targetAgentId, 'chief-new');
  assert.deepEqual(ok.state.records, [{ id: 'n1', status: 'delivered' }]);
  const missing = senderFixture(async () => { throw new AgentChannelError('找不到幕僚长会话', 'target-missing'); });
  await assert.rejects(missing.send(notice()), (e: unknown) => e instanceof AgentChannelError);
  assert.equal(missing.state.failed[0]![0], 'paseo-agent');
  assert.deepEqual(missing.state.records, [{ id: 'n1', status: 'failed' }]);
});

test('引擎：发送报错（结果未知）时不重发，审计记 delivery-unknown；找不到目标时退避重试', async () => {
  const at = Date.parse('2026-12-02T03:00:00.000Z');
  const run = async (error: Error) => {
    const sender = senderFixture(async () => { throw error; });
    const audits: Record<string, unknown>[] = [];
    const engine = new Engine({ hostId: 'h', machine: 'h', delivery: 'live', mains: ['main'], children: {} }, emptyState(), async () => {}, sender.send, async () => true, async entry => { audits.push(entry); });
    await engine.enqueue('error', 'main', {}, 'err-1', undefined, undefined, at);
    await engine.tick(at);
    return { engine, audits, sender };
  };
  const unknown = await run(new AgentChannelError('发给幕僚长会话失败，结果未知', 'send-failed', true));
  assert.equal(unknown.engine.state.outbox.length, 0, '结果未知：移出队列，不重发');
  assert.equal(unknown.audits.find(a => a.phase === 'delivery-unknown')?.reason, 'send-failed');
  assert.equal(unknown.sender.state.failed.length, 1);
  const missing = await run(new AgentChannelError('找不到幕僚长会话', 'target-missing'));
  assert.equal(missing.engine.state.outbox.length, 1, '已知没有发送：留在队列中退避重试');
  assert.equal(missing.engine.state.outbox[0]!.attempts, 1);
});

/** 运行时：paseo-agent 通道，网页提问经真实投递流程发给假宿主上的幕僚长会话。 */
async function runtimeFixture(options: { chief: boolean; duplicate?: boolean; objects?: { newProjects?: boolean; newWorkspaces?: boolean } }) {
  const dir = await mkdtemp(join(tmpdir(), 'esc-chief-'));
  const sent: Array<{ agentId: string; text: string; options: unknown }> = [];
  const warnings: string[] = [];
  const targetAlerts = new EscalationTargetAlerts(join(dir, 'target-alerts.json'), line => warnings.push(line));
  const chief = { id: 'chief-1', title: '幕僚长', workspaceId: 'w-chief', labels: { role: 'coordinator' }, createdAt: '2026-12-02T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z', archivedAt: null };
  const previous = { ...chief, id: 'chief-old', createdAt: '2026-11-30T00:00:00.000Z', updatedAt: '2026-12-03T00:00:00.000Z', archivedAt: null as string | null };
  const candidates = options.chief ? options.duplicate ? [previous, chief] : [chief] : [];
  const subscription = { subscribe: () => () => {}, release: async () => {} };
  const page = { hasMore: false, nextCursor: null };
  type WorkspaceUpdate = { type: 'workspace_update'; payload: { kind: 'upsert'; workspace: { id: string; name: string; workspaceDirectory: string } } };
  type ProjectUpdate = { kind: 'upsert'; project: { projectId: string; projectDisplayName: string; projectRootPath: string } };
  let workspaceUpdate: ((message: WorkspaceUpdate) => void) | undefined;
  let projectUpdate: ((message: ProjectUpdate) => void) | undefined;
  const paseo = {
    workspaces: { list: async () => ({
      entries: options.chief ? [{ id: 'w-chief', name: '幕僚长', labels: ['幕僚长'], workspaceDirectory: '/tmp/x' }] : [],
      subscription: { ...subscription, subscribe: ({ update }: { update: (message: WorkspaceUpdate) => void }) => { workspaceUpdate = update; return () => {}; } },
      pageInfo: page,
    }) },
    projects: {
      list: async () => ({ projects: [] }),
      subscribe: (update: (message: ProjectUpdate) => void) => { projectUpdate = update; return () => {}; },
    },
    agents: {
      list: async (input?: { filter?: { labels?: Record<string, string> } }) => ({
        entries: input?.filter?.labels?.role === 'coordinator' ? candidates.filter(agent => !agent.archivedAt).map(agent => ({ agent })) : [],
        subscription, pageInfo: page,
      }),
      ref: (id: string) => ({ refresh: async () => ({ agent: candidates.find(agent => agent.id === id) }), current: () => null, send: async (text: string, opts: unknown) => { sent.push({ agentId: id, text, options: opts }); } }),
    },
  };
  const settings = { enabled: true, timezone: 'Asia/Singapore', immediate: [{ days: 'daily' as const, from: '00:00', to: '23:59' }], delayMinutes: 0 };
  const runtime = new EscalationRuntime({
    directory: dir, targetAlerts, machineName: 'macbook',
    section: EscalationSectionSchema.parse({ timezone: settings.timezone, immediate: settings.immediate, delayMinutes: 0, newObjects: !!options.objects, ...options.objects, quotaAlerts: { enabled: false }, channel: 'paseo-agent', target: DEFAULT_ESCALATION_TARGET }),
    settings: { read: () => settings, update: (patch: Partial<typeof settings>) => Object.assign(settings, patch), error: () => null } as never,
    server: { addHook: () => () => {} } as never,
    daemon: { ready: async () => ({ paseo, client: { getLastServerInfoMessage: () => ({ serverId: 'srv_local' }), listHosts: async () => ({ self: { serverId: 'srv_local', label: '验收 Mac mini' }, hosts: [] }) } }) } as never,
    roles: { read: async () => ({ pinned: new Set<string>(), archived: new Set<string>() }) } as never,
    credentials: async () => { throw new Error('不应读取 webhook 凭据'); },
    log: () => {},
  });
  await runtime.start();
  let n = 0;
  const ask = () => runtime.enqueueExternal({
    id: `browser:q${++n}`, sessionId: `s${n}`, fingerprint: `fp${n}`, source: 'browser', title: '网页会话', at: new Date().toISOString(),
    state: 'pending', reason: '等待回答', prompts: [{ question: `问题 ${n}`, header: '问题', multiSelect: false, allowOther: true, options: [] }],
  } as never);
  const settle = () => new Promise(r => setTimeout(r, 120));
  return {
    runtime, sent, ask, settle, warnings, previous,
    createWorkspace: () => workspaceUpdate?.({ type: 'workspace_update', payload: { kind: 'upsert', workspace: { id: 'w-new', name: '重复工作区', workspaceDirectory: '/tmp/x' } } }),
    createProject: () => projectUpdate?.({ kind: 'upsert', project: { projectId: 'project-1', projectDisplayName: '示例项目', projectRootPath: '/tmp/project' } }),
    done: async () => { await runtime.stop(); await rm(dir, { recursive: true, force: true }); },
  };
}

test('默认保留新项目一行通知，同路径重复的新工作区不推送', async () => {
  const f = await runtimeFixture({ chief: true, objects: {} });
  try {
    f.createWorkspace();
    f.createProject();
    for (let attempt = 0; attempt < 20 && !f.sent.length; attempt++) await f.settle();
    assert.deepEqual(f.sent.map(item => item.text), ['【升级通知】新项目 · 「示例项目」 · macbook · 请核对项目名称']);
  } finally { await f.done(); }
});

test('运行时：提问排队发给幕僚长会话（activeTurnBehavior=queue），不读 webhook 凭据', async () => {
  const f = await runtimeFixture({ chief: true });
  try {
    f.ask(); await f.settle();
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0]!.agentId, 'chief-1');
    assert.equal((f.sent[0]!.options as { activeTurnBehavior: string }).activeTurnBehavior, 'queue');
    assert.match(f.sent[0]!.text.split('\n')[0]!, /^【升级通知】提问 · 「网页会话」 · macbook · 问题 1 · 请提醒用户到原页面回答/);
    assert.equal((await f.runtime.snapshot()).error, null);
  } finally { await f.done(); }
});

test('运行时：找不到幕僚长会话时连续 3 次后快照告警', async () => {
  const f = await runtimeFixture({ chief: false });
  try {
    for (let i = 0; i < 3; i++) { f.ask(); await f.settle(); }
    assert.equal(f.sent.length, 0);
    assert.equal((await f.runtime.snapshot()).error, '升级通知已连续 3 次投递失败（最近一次：找不到幕僚长会话）');
  } finally { await f.done(); }
});

/** 收尾、容量、换号通知器：跟随 escalation.channel。 */
async function notifierFixture(channel: 'webhook' | 'paseo-agent', host: AgentChannelHost) {
  const { createNotifier } = await import('../server/modules/dispatch-finalize/notifier.ts');
  const { readFile } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'esc-notifier-'));
  const value = EscalationSectionSchema.parse({ channel });
  const opened: Array<string | undefined> = [];
  const machine = { machine: 'macmini', section: () => ({ ok: true, value }) } as never;
  const notifier = await createNotifier(machine, dir, { open: async id => { opened.push(id); return host; } });
  const audits = async () => (await readFile(join(dir, 'notification-events.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { phase: string; event?: string; reason?: string });
  const outbox = async () => (JSON.parse(await readFile(join(dir, 'notification-state.json'), 'utf8')) as { outbox: unknown[] }).outbox;
  return { notifier, opened, audits, outbox, done: async () => { notifier.stop(); await rm(dir, { recursive: true, force: true }); } };
}

test('收尾与容量通知器：paseo-agent 通道排队发给幕僚长会话，摘要用中文事件名', async () => {
  const fake = fakeHost();
  const f = await notifierFixture('paseo-agent', fake.host);
  try {
    await f.notifier.send('main_finalized', { agentId: 'main', ok: true }, 'finalize:main:2702:ok');
    await f.notifier.send('lb_exception', { oldAgentId: 'main', reason: 'needs_review' }, 'lb_exception:main:needs_review:recovery');
    assert.equal(fake.sent.length, 2);
    assert.equal(fake.sent[0]!.agentId, 'chief-new');
    assert.equal(fake.sent[0]!.text.split('\n')[0], '【升级通知】主会话收尾 · 会话 · macmini · 收尾完成，请更新巡检名单和工单');
    assert.match(fake.sent[1]!.text, /^【升级通知】换号异常 · 会话 · macmini · 请读回迁移状态与审计/);
    assert.match(fake.sent[1]!.text, /^reason=needs_review$/m);
    assert.equal(fake.sent[0]!.messageId, 'finalize:main:2702:ok');
    assert.deepEqual(await f.outbox(), []);
    assert.deepEqual((await f.audits()).filter(a => a.phase === 'delivered').map(a => a.event), ['main_finalized', 'lb_exception'], '送达后审计写 delivered');
  } finally { await f.done(); }
});

test('收尾与容量通知器：幕僚长通道下容量事件只记录、不发送；换号事件照常送达', async () => {
  const fake = fakeHost();
  const f = await notifierFixture('paseo-agent', fake.host);
  try {
    await f.notifier.send('capacity', { available: 1 }, 'capacity:1');
    await f.notifier.send('main_migrated', { oldAgentId: 'a' }, 'main_migrated:a::1');
    assert.deepEqual(fake.sent.map(item => item.text.split('\n')[0]), ['【升级通知】主会话换号 · 会话 · macmini · 请更新巡检名单和工单']);
    assert.deepEqual(await f.outbox(), []);
    const audits = await f.audits();
    assert.deepEqual(audits.filter(a => a.event === 'capacity').map(a => a.phase), ['queued', 'recorded-only']);
    assert.deepEqual(audits.filter(a => a.event === 'main_migrated').map(a => a.phase), ['queued', 'delivered']);
  } finally { await f.done(); }
});

test('收尾与容量通知器：发送报错按结果未知处理，不重发；找不到目标留在队列重试；webhook 通道不走幕僚长通道', async () => {
  const failing = await notifierFixture('paseo-agent', fakeHost({ send: async () => { throw new Error('SEND_FAILED'); } }).host);
  try {
    await failing.notifier.send('lb_exception', { oldAgentId: 'a', reason: 'manual' }, 'lb_exception:a:manual:1');
    assert.deepEqual(await failing.outbox(), [], '结果未知：移出队列');
    const unknown = (await failing.audits()).find(a => a.phase === 'delivery-unknown')!;
    assert.deepEqual({ event: unknown.event, reason: unknown.reason }, { event: 'lb_exception', reason: 'send-failed' });
  } finally { await failing.done(); }
  const missing = await notifierFixture('paseo-agent', fakeHost({ agents: async () => [] }).host);
  try {
    await missing.notifier.send('main_migrated', { oldAgentId: 'a' }, 'main_migrated:a::1');
    assert.equal((await missing.outbox()).length, 1, '已知没有发送：留在队列中退避重试');
    assert.ok((await missing.audits()).some(a => a.phase === 'delivery-failed'));
  } finally { await missing.done(); }
  const webhook = await notifierFixture('webhook', fakeHost().host);
  try {
    await webhook.notifier.send('capacity', { available: 1 }, 'capacity:2');
    assert.deepEqual(webhook.opened, [], 'webhook 通道不打开幕僚长通道');
    assert.ok((await webhook.audits()).some(a => a.phase === 'delivery-failed'), 'webhook 通道照常投递容量事件（引擎的失败审计不带事件名）；没有配置 webhook 时按改动前的行为记投递失败');
  } finally { await webhook.done(); }
});

test('快照：paseo-agent 通道给出通道和解析到的幕僚长会话（会话名、所在主机）', async () => {
  const f = await runtimeFixture({ chief: true });
  try {
    const snapshot = await f.runtime.snapshot();
    assert.equal(snapshot.channel, 'paseo-agent');
    assert.deepEqual(snapshot.target, { found: true, agentId: 'chief-1', title: '幕僚长', host: '验收 Mac mini', workspaceLabel: '幕僚长', agentLabels: { role: 'coordinator' }, error: null });
  } finally { await f.done(); }
  const missing = await runtimeFixture({ chief: false });
  try {
    const snapshot = await missing.runtime.snapshot();
    assert.equal(snapshot.target?.found, false);
    assert.equal(snapshot.target?.error, null, '只是没有匹配的会话，不是读取失败');
  } finally { await missing.done(); }
});

test('前任更新更晚时仍投给新任，同组只告警一次，前任归档后快照清除告警', async () => {
  const f = await runtimeFixture({ chief: true, duplicate: true });
  try {
    const conflict = '幕僚长工作区有多个总协调候选（chief-1、chief-old）';
    assert.equal((await f.runtime.snapshot()).error, conflict);
    await f.runtime.testWebhook();
    await f.runtime.testWebhook();
    assert.deepEqual(f.sent.map(item => item.agentId), ['chief-1', 'chief-1']);
    assert.deepEqual(f.warnings, [conflict]);
    f.previous.archivedAt = '2026-12-03T00:00:00.000Z';
    const after = await f.runtime.snapshot();
    assert.equal(after.target?.agentId, 'chief-1');
    assert.equal(after.error, null);
    assert.deepEqual(f.warnings, [conflict]);
  } finally { await f.done(); }
});

test('候选告警按编号集合跨重载去重，候选组变化时警告新的一组', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'esc-chief-alerts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'target-alerts.json');
  const warnings: string[] = [];
  const tracker = new EscalationTargetAlerts(path, line => warnings.push(line));
  tracker.observe(['old', 'new']);
  tracker.observe(['new']);
  assert.equal(tracker.alert(), null);
  const reloaded = new EscalationTargetAlerts(path, line => warnings.push(line));
  reloaded.observe(['new', 'old']);
  assert.equal(warnings.length, 1);
  reloaded.observe(['new', 'newer']);
  assert.equal(warnings.length, 2);
});

test('测试通知：paseo-agent 通道排队发给幕僚长，摘要标明测试，不读 webhook 凭据', async () => {
  const f = await runtimeFixture({ chief: true });
  try {
    const result = await f.runtime.testWebhook();
    assert.deepEqual(result, { sent: true, message: '测试通知已排队发给幕僚长会话（幕僚长）' });
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0]!.text.split('\n')[0]!, /^【升级通知】测试 · /);
    assert.equal((f.sent[0]!.options as { activeTurnBehavior: string }).activeTurnBehavior, 'queue');
  } finally { await f.done(); }
  const missing = await runtimeFixture({ chief: false });
  try {
    assert.deepEqual(await missing.runtime.testWebhook(), { sent: false, message: '测试通知发送失败：找不到幕僚长会话（工作区标签“幕僚长”）' });
  } finally { await missing.done(); }
});

/** 与生产首条真实提问同等长度的单问提问（问题约 170 字、三个带说明的选项）。 */
function realisticAsked(extra: Partial<Notice> = {}): Notice {
  const question = 'AI 录入三页衔接的设计稿已发布：https://example.com/odd-pages/0123456789abcdef0123456789abcdef/index.html 。三节各三个方案，我的推荐是「统一面包屑并在入口显示待处理数」「按状态分组全部展开、待我处理置顶」「在资源详情弹窗上传后直达执行详情」。你怎么定？';
  const options = [
    { label: '三节都按推荐 (Recommended)', description: '三页用同款面包屑、入口带待处理数；列表按状态分组展开、每行有下一步按钮；资源详情弹窗上传、提交后直达执行详情。选定后派 A 组实现。' },
    { label: '我在页面上逐节选好再告诉你', description: '你在审阅页底部复制选择摘要，发给我；我按你的选择派发实现。' },
    { label: '方向不对，我补充意见', description: '用「其他」写下你想要的样子，我按意见重做原型。' },
  ];
  const input = { questions: [{ question, header: '录入设计稿', options, multiSelect: false, allowOther: true }] };
  const base = notice({ title: '【商家端体验收口】【主会话】去开发者化与界面缺陷八张单', questionSummary: { text: question, questions: input.questions as never, options: options as never, recommended: [options[0]] as never }, data: { id: 'permission-1', provider: 'claude', name: 'AskUserQuestion', kind: 'question', description: options.map(o => o.label).join(' / '), title: question, input, metadata: { toolUseId: 'toolu_1' } }, ...extra });
  return base;
}

test('提问只列一份问题和选项，保留链接、推荐、精确答复键和本人确认限制', () => {
  const n = realisticAsked();
  const data = n.data as { name: string };
  const message = agentMessage({ ...n, data: { ...data, name: 'request_user_input' }, extra: {
    audience: { ownerOnly: true, category: 'local_confirm', reason: '需要本机确认' }, needId: '2620',
  } }, undefined, 'srv_local');
  assert.equal(message.split(n.questionSummary!.text).length, 2, '问题正文只出现一次');
  assert.match(message, /https:\/\/example\.com\/odd-pages\//);
  assert.match(message, /选项：三节都按推荐 .*同款面包屑/);
  assert.match(message, /请提醒用户本人回答（需要本机确认）/);
  assert.match(message, /^answerVia=paseo-permission$/m);
  assert.match(message, /^ownerOnly=true$/m);
  assert.match(message, /^answerKey=录入设计稿$/m);
  assert.doesNotMatch(message, /结构化负载|toolu_1/);
  assert.ok(Buffer.byteLength(message) < 1600, `整条消息 ${Buffer.byteLength(message)} 字节`);
});

test('保留网页答复链接和去重键，浏览器提问不提供会话权限指令', () => {
  const message = agentMessage(notice({ agentId: '', data: { source: 'browser', id: 'q1', fingerprint: 'fp1', url: 'https://example.com/chat' } }));
  assert.match(message, /请提醒用户到原页面回答 · https:\/\/example\.com\/chat/);
  assert.match(message, /^answerVia=browser-only$/m);
  assert.match(message, /^correlationKey=browser:q1:fp1$/m);
  assert.doesNotMatch(message, /^requestId=/m);
});

test('子会话转发发送行动摘要和请求编号，保留命令退出码和出错链接', () => {
  const question = sessionMessage(realisticAsked(), { heading: '会话事件通知', sourceServerId: 'srv_child' });
  assert.match(question, /^【会话事件通知】提问 · /);
  assert.match(question, /^requestId=p$/m);
  assert.match(question, /^serverId=srv_child$/m);
  assert.doesNotMatch(question, /结构化负载|toolu_1/);
  const shell = sessionMessage(notice({ event: 'error', data: {
    callId: 'shell-id', status: 'failed', commandFollowup: true,
    detail: { type: 'shell', exitCode: 128, output: `${'长'.repeat(200)} https://example.com/checks/1` },
  } }), { heading: '会话事件通知' });
  assert.match(shell, /命令退出码 128.*https:\/\/example\.com\/checks\/1 · 请核对原会话并处理/);
  assert.doesNotMatch(shell, /shell-id|commandFollowup/);
});

test('换号保留新旧会话和异常原因，新建通知省去内部路径和属性', () => {
  const migrated = agentMessage(notice({ event: 'main_migrated', agentId: '', title: null, data: { oldAgentId: 'a', newAgentId: 'b', fromProvider: 'claude', toProvider: 'claude-2', needId: '152', reason: 'five_hour' } }));
  assert.match(migrated, /需求 #152.*claude → claude-2.*请更新巡检名单和工单/);
  assert.match(migrated, /^oldAgentId=a\nnewAgentId=b\nreason=five_hour$/m);
  const exception = agentMessage(notice({ event: 'lb_exception', agentId: '', title: null, data: { oldAgentId: 'a', reason: 'manual', trigger: 'weekly', shadow: true } }));
  assert.match(exception, /请记录本次试算/);
  assert.match(exception, /^shadow=true$/m);
  const workspace = agentMessage(notice({ event: 'new_workspace', agentId: '', title: null, data: { title: '新工作区', workspaceId: 'w-new', duplicateWorkspaceIds: ['w-old'], path: '/tmp/private' } }));
  assert.match(workspace, /有 1 个同路径工作区，请核对重复项及命名和阶段/);
  assert.match(workspace, /^workspaceId=w-new$/m);
  assert.doesNotMatch(workspace, /w-old|private/);
});

test('原地换号分别呈现等待答复、切换完成和回退新建', () => {
  const data = { oldAgentId: 'a', fromProvider: 'claude', toProvider: 'claude-2', needId: '152', reason: 'five_hour' };
  const queued = agentMessage(notice({ event: 'main_switch_queued', agentId: '', data: { ...data, waitingForAnswer: true } }));
  assert.match(queued, /主会话切换已排队.*等提问答复后生效/);
  assert.doesNotMatch(queued, /切换完成|newAgentId/);
  const switched = agentMessage(notice({ event: 'main_provider_switched', agentId: '', data: { ...data, newAgentId: 'a', method: 'provider_switch' } }));
  assert.match(switched, /主会话原地切换完成.*同一会话读回/);
  assert.match(switched, /^method=provider_switch$/m);
  const fallback = agentMessage(notice({ event: 'main_migrated', agentId: '', data: { ...data, newAgentId: 'b', method: 'new_session', fallbackReason: 'switch_timeout' } }));
  assert.match(fallback, /回退到新建会话并接任/);
  assert.match(fallback, /^fallbackReason=switch_timeout$/m);
});

test('webhook 负载不受影响：仍含原始数据、问题摘要和 paseo_agent_id', () => {
  const payload = webhookPayload(realisticAsked());
  assert.ok(payload.data && payload.questionSummary);
  assert.equal(payload.paseo_agent_id, 'main');
});
