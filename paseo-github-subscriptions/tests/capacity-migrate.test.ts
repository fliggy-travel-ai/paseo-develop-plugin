import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MigrationJournal } from '../server/modules/capacity/journal.ts';
import { reconcileSwitch, type ProviderSwitchPort } from '../server/modules/capacity/provider-switch.ts';
import { providerSwitchPort } from '../server/modules/capacity/daemon-migration.ts';
import { strict as assert } from 'node:assert';
import { migrate, leaseActive, type MigrationPort, type MigrationAgent } from '../server/modules/capacity/migrate.ts';
import { calculate } from '../server/modules/capacity/model.ts';
const now = Date.parse('2026-01-01T02:30:00Z');
const account = (provider: string, five: number) => calculate({ provider, now, agents: [], report: { fetchedAt: new Date(now).toISOString(), report: { status: 'available', planLabel: 'Max 5x', windows: [{ id: 'five_hour', remainingPct: five, resetsAt: '2026-01-01T05:00:00Z' }, { id: 'weekly', remainingPct: 80 }] } } });
function fixture() {
  const agent: MigrationAgent = { id: 'old', cwd: '/work', workspaceId: 'w', provider: 'claude-1', model: 'model', title: null, labels: { role: 'main', need: '1' } };
  const agents = new Map<string, MigrationAgent>([['old', agent], ['child', { ...agent, id: 'child', labels: { 'paseo.parent-agent-id': 'old', 'paseo.parent-server-id': 'server' } }]]);
  const calls: string[] = []; let resume = true;
  const port: MigrationPort = {
    read: async id => agents.get(id) ?? null, update: async (id, labels) => { calls.push(`update:${id}`); Object.assign(agents.get(id)!.labels, labels); },
    journal: { begin: async () => {}, markStarted: async () => {}, saveResume: async () => {}, review: async () => {}, finish: async () => {} }, continueWork: async () => { calls.push('continue'); },
    delay: async () => {}, autoResume: async () => resume, setAutoResume: async (_, value) => { resume = value; calls.push(`resume:${value}`); },
    stop: async (_agent, reason, mark) => { if (reason === 'weekly') mark(); return true; }, create: async (_, provider, mark) => { mark(); calls.push(`create:${provider}`); agents.set('new', { ...agent, id: 'new', labels: { role: 'main', need: '1' } }); return 'new'; },
    finalize: async () => true, verify: async () => 'ok', children: async () => ['child'], serverId: () => 'server',
    archive: async id => { calls.push(`archive:${id}`); }, audit: async () => {}, notify: async event => { calls.push(event); },
  };
  return { agent, port, calls, agents, resume: () => resume };
}
test('影子模式只记录和通知，不写会话', async () => {
  const f = fixture(); assert.equal(await migrate(f.port, f.agent, [account('claude-1', 0), account('claude-2', 100)], 'shadow', now), 'shadow');
  assert.deepEqual(f.calls, ['main_migration_planned']);
});
test('迁移先改挂子会话，再归档原会话', async () => {
  const f = fixture(); assert.equal(await migrate(f.port, f.agent, [account('claude-1', 0), account('claude-2', 100)], 'live', now), 'migrated');
  assert.ok(f.calls.indexOf('update:child') < f.calls.indexOf('archive:old')); assert.equal(f.agents.get('child')!.labels['paseo.parent-agent-id'], 'new');
});
test('成功标记在归档前保存，源会话复活后不再迁移', async () => {
  const fixtureState = fixture();
  const archive = fixtureState.port.archive;
  fixtureState.port.archive = async id => {
    if (id === 'old') assert.equal(fixtureState.agent.labels['dsh.migration-successor'], 'new');
    await archive(id);
  };
  const accounts = [account('claude-1', 0), account('claude-2', 100)];
  assert.equal(await migrate(fixtureState.port, fixtureState.agent, accounts, 'live', now), 'migrated');
  fixtureState.agent.status = 'error';
  fixtureState.agent.archivedAt = null;
  fixtureState.calls.length = 0;
  assert.equal(await migrate(fixtureState.port, fixtureState.agent, accounts, 'live', now + 31 * 60_000), 'ineligible');
  assert.deepEqual(fixtureState.calls, []);
});
test('快照过期时不迁移已归档或已关闭的源会话', async () => {
  for (const state of [{ archivedAt: 'archived' }, { status: 'closed' }]) {
    const fixtureState = fixture();
    Object.assign(fixtureState.agent, state);
    assert.equal(await migrate(fixtureState.port, fixtureState.agent, [account('claude-1', 0), account('claude-2', 100)], 'live', now), 'ineligible');
    assert.deepEqual(fixtureState.calls, []);
  }
});
test('归档明确失败时回滚成功标记，结果未知时保留标记', async () => {
  for (const uncertain of [false, true]) {
    const fixtureState = fixture();
    const read = fixtureState.port.read;
    let archiveAttempted = false;
    fixtureState.port.archive = async id => {
      if (id === 'old') { archiveAttempted = true; throw Error('archive failed'); }
      fixtureState.calls.push(`archive:${id}`);
    };
    fixtureState.port.read = async id => uncertain && archiveAttempted && id === 'old' ? null : read(id);
    assert.equal(await migrate(fixtureState.port, fixtureState.agent, [account('claude-1', 0), account('claude-2', 100)], 'live', now), uncertain ? 'archive_unknown' : 'archive_failed');
    assert.equal(fixtureState.agent.labels['dsh.migration-successor'], uncertain ? 'new' : '');
    assert.equal(fixtureState.calls.includes('archive:new'), !uncertain);
  }
});
test('成功标记写入后报错时也回滚，不归档源会话', async () => {
  const fixtureState = fixture();
  const update = fixtureState.port.update;
  fixtureState.port.update = async (id, labels) => {
    await update(id, labels);
    if (labels['dsh.migration-successor'] === 'new') throw Error('response lost');
  };
  assert.equal(await migrate(fixtureState.port, fixtureState.agent, [account('claude-1', 0), account('claude-2', 100)], 'live', now), 'operation_failed');
  assert.equal(fixtureState.agent.labels['dsh.migration-successor'], '');
  assert.ok(fixtureState.calls.includes('archive:new'));
  assert.equal(fixtureState.calls.includes('archive:old'), false);
});
test('迁移中每步失败时保留原会话并恢复自动继续', async () => {
  for (const step of ['stop', 'create', 'finalize', 'verify', 'children'] as const) {
    const f = fixture(); (f.port[step] as unknown) = async (...args: unknown[]) => { if (step === 'create') (args[2] as () => void)(); throw Error('failure'); };
    assert.equal(await migrate(f.port, f.agent, [account('claude-1', 0), account('claude-2', 100)], 'live', now), step === 'create' ? 'create_unknown' : 'operation_failed');
    assert.equal(f.calls.includes('archive:old'), false); assert.equal(f.resume(), true); assert.ok(f.calls.includes('lb_exception'));
  }
});
test('锁有效期和点名账号例外', async () => {
  assert.equal(leaseActive(`plugin:${now + 1000}:x`, now), true); assert.equal(leaseActive('released:1', now), false);
  const f = fixture(); f.agent.labels['dsh.lb'] = 'manual'; assert.equal(await migrate(f.port, f.agent, [account('claude-1', 0), account('claude-2', 100)], 'live', now), 'manual');
  assert.deepEqual(f.calls, ['lb_exception']);
});
test('租约被覆盖时不停止或归档会话', async () => {
  const f = fixture(); f.port.read = async () => ({ ...f.agent, labels: { ...f.agent.labels, 'dsh.migration-lease': 'plugin:1:other' } });
  assert.equal(await migrate(f.port, f.agent, [account('claude-1', 0), account('claude-2', 100)], 'live', now), 'lease_conflict');
  assert.equal(f.calls.includes('resume:false'), false); assert.equal(f.calls.includes('archive:old'), false);
});
test('改挂读回失败时恢复子会话和原会话的自动继续', async () => {
  const f = fixture(); const read = f.port.read;
  let reads = 0; f.port.read = async id => id === 'child' && reads++ === 0 ? { ...f.agents.get('child')!, labels: {} } : read(id);
  assert.equal(await migrate(f.port, f.agent, [account('claude-1', 0), account('claude-2', 100)], 'live', now), 'child_readback_failed');
  assert.equal(f.agents.get('child')!.labels['paseo.parent-agent-id'], 'old'); assert.equal(f.resume(), true);
  assert.ok(f.calls.includes('archive:new')); assert.equal(f.calls.includes('archive:old'), false);
});
test('限额首条输出可尝试第二个目标', async () => {
  const f = fixture(); let count = 0; f.port.verify = async () => ++count === 1 ? 'quota' : 'ok';
  assert.equal(await migrate(f.port, f.agent, [account('claude-1', 0), account('claude-2', 100), account('claude-3', 100)], 'live', now), 'migrated');
  assert.equal(f.calls.filter(c => c.startsWith('create:')).length, 2); assert.ok(f.calls.includes('archive:new'));
});

test('周额度迁移失败后通知原会话继续工作，保留原自动继续值', async () => {
  const f = fixture(); f.port.create = async (_a, _p, mark) => { mark(); throw Error('failure'); };
  const source = account('claude-1', 50); source.weekly!.remainingPct = 5;
  assert.equal(await migrate(f.port, f.agent, [source, account('claude-2', 100)], 'live', now), 'create_unknown');
  assert.equal(f.resume(), true); assert.ok(f.calls.includes('continue'));
});

test('归档结果未知及回退不完整时保留待审记录和租约', async () => {
  for (const scenario of ['archive_unknown', 'rollback_incomplete'] as const) {
    const f = fixture(); let marked = ''; let finished = false;
    f.port.journal.review = async (_id, reason) => { marked = reason; };
    f.port.journal.finish = async () => { finished = true; };
    if (scenario === 'archive_unknown') {
      const read = f.port.read; let afterArchive = false;
      f.port.archive = async id => { if (id === 'old') { afterArchive = true; throw Error('unknown'); } };
      f.port.read = async id => id === 'old' && afterArchive ? null : read(id);
    } else {
      f.port.children = async () => ['child'];
      f.port.read = async id => id === 'child' ? { ...f.agents.get('child')!, labels: {} } : f.agents.get(id) ?? null;
    }
    assert.equal(await migrate(f.port, f.agent, [account('claude-1', 0), account('claude-2', 100)], 'live', now), scenario);
    assert.equal(marked, scenario); assert.equal(finished, false);
    assert.equal(f.agent.labels['dsh.migration-state'], 'needs_review');
    assert.ok(f.agent.labels['dsh.migration-lease']?.startsWith(scenario === 'archive_unknown' ? 'released:' : 'plugin:'));
    assert.ok(f.calls.includes('lb_exception'));
  }
});
test('关闭自动继续前已持久保存原值，失败时按保存值恢复', async () => {
  const f = fixture(); let saved: boolean | undefined;
  f.port.journal.saveResume = async (_id, value) => { saved = value; };
  const set = f.port.setAutoResume;
  f.port.setAutoResume = async (id, value) => { if (!value) assert.equal(saved, true); await set(id, value); };
  f.port.stop = async () => false;
  assert.equal(await migrate(f.port, f.agent, [account('claude-1', 0), account('claude-2', 100)], 'live', now), 'stop_unconfirmed');
  assert.equal(f.resume(), true);
});
test('锁写入后停止：可读回时释放锁，不可读回时保留未开始记录', async () => {
  for (const readable of [true, false]) {
    const f = fixture(); let finished = false; let began = false; let review = false;
    f.port.journal.begin = async () => { began = true; };
    f.port.journal.finish = async () => { finished = true; };
    f.port.journal.review = async () => { review = true; };
    f.port.delay = async () => { throw Error('stopped'); };
    if (!readable) f.port.read = async () => { throw Error('offline'); };
    const outcome = await migrate(f.port, f.agent, [account('claude-1', 0), account('claude-2', 100)], 'live', now);
    assert.equal(began, true); assert.equal(review, false);
    assert.equal(outcome, readable ? 'stopped' : 'lock_unverified');
    assert.equal(finished, readable);
    assert.ok(f.agent.labels['dsh.migration-lease']?.startsWith(readable ? 'released:' : 'plugin:'));
  }
});
test('创建前失败安全回退；请求发出后的失败保留待审', async () => {
  for (const issued of [false, true]) {
    const f = fixture(); let reviewed = false;
    f.port.journal.review = async () => { reviewed = true; };
    f.port.create = async (_agent, _provider, mark) => { if (issued) mark(); throw Error('source_unavailable'); };
    const outcome = await migrate(f.port, f.agent, [account('claude-1', 0), account('claude-2', 100)], 'live', now);
    assert.equal(outcome, issued ? 'create_unknown' : 'create_failed'); assert.equal(reviewed, issued);
    assert.equal(f.calls.includes('archive:old'), false); assert.equal(f.resume(), true);
  }
});
test('成功迁移在归档原会话前释放锁', async () => {
  const f = fixture(); const archive = f.port.archive;
  f.port.archive = async id => { if (id === 'old') assert.ok(f.agent.labels['dsh.migration-lease']?.startsWith('released:')); await archive(id); };
  assert.equal(await migrate(f.port, f.agent, [account('claude-1', 0), account('claude-2', 100)], 'live', now), 'migrated');
});
test('待审异常包含原自动继续值和失败原因', async () => {
  const f = fixture(); let detail: Record<string, unknown> | undefined;
  f.port.notify = async (event, data) => { if (event === 'lb_exception') detail = data; };
  f.port.create = async (_agent, _provider, mark) => { mark(); throw Error('network'); };
  assert.equal(await migrate(f.port, f.agent, [account('claude-1', 0), account('claude-2', 100)], 'live', now), 'create_unknown');
  assert.equal(detail?.reason, 'create_unknown'); assert.equal(detail?.autoResume, true); assert.equal(detail?.trigger, 'five_hour');
});
test('归档前释放锁失败时原会话不归档并转待审', async () => {
  const f = fixture(); const update = f.port.update;
  f.port.update = async (id, labels) => { if (labels['dsh.migration-lease']?.startsWith('released:')) throw Error('offline'); await update(id, labels); };
  let reason = ''; f.port.journal.review = async (_id, value) => { reason = value; };
  assert.equal(await migrate(f.port, f.agent, [account('claude-1', 0), account('claude-2', 100)], 'live', now), 'lease_release_failed');
  assert.equal(reason, 'lease_release_failed'); assert.equal(f.calls.includes('archive:old'), false);
});
test('锁确认前失败只发一条异常，并报告最终锁确认结果', async () => {
  for (const readable of [true, false]) {
    const f = fixture(); const notices: Record<string, unknown>[] = [];
    f.port.notify = async (event, data) => { if (event === 'lb_exception') notices.push(data); };
    f.port.delay = async () => { throw Error('stopped'); };
    if (!readable) f.port.read = async () => { throw Error('offline'); };
    const outcome = await migrate(f.port, f.agent, [account('claude-1', 0), account('claude-2', 100)], 'live', now);
    assert.equal(notices.length, 1); assert.equal(notices[0]?.reason, readable ? 'stopped' : 'lock_unverified');
    assert.equal(outcome, readable ? 'stopped' : 'lock_unverified');
  }
});
test('锁写入前的记录失败也只发一条异常', async () => {
  const f = fixture(); const notices: Record<string, unknown>[] = [];
  f.port.journal.begin = async () => { throw Error('disk'); };
  f.port.notify = async (event, data) => { if (event === 'lb_exception') notices.push(data); };
  assert.equal(await migrate(f.port, f.agent, [account('claude-1', 0), account('claude-2', 100)], 'live', now), 'operation_failed');
  assert.equal(notices.length, 1); assert.equal(notices[0]?.reason, 'operation_failed');
  assert.equal(f.agent.labels['dsh.migration-lease'], undefined);
});
test('1808 没有可接账号：不发异常，打开原会话自动继续，等原账号额度恢复', async () => {
  const f = fixture(); let resume = false; const audits: Record<string, unknown>[] = [];
  f.port.autoResume = async () => resume; f.port.setAutoResume = async (_, value) => { resume = value; f.calls.push(`resume:${value}`); };
  f.port.audit = async entry => { audits.push(entry); };
  assert.equal(await migrate(f.port, f.agent, [account('claude-1', 0), account('claude-2', 10)], 'live', now), 'no_target');
  assert.deepEqual(f.calls, ['resume:true']); assert.equal(resume, true);
  assert.equal(audits[0]!.action, 'wait_for_reset'); assert.equal(audits[0]!.autoResume, true);
  const shadow = fixture(); assert.equal(await migrate(shadow.port, shadow.agent, [account('claude-1', 0)], 'shadow', now), 'no_target');
  assert.deepEqual(shadow.calls, [], '影子模式不改会话、不发异常');
});
test('1808 新会话在归档原会话前已出错：不归档原会话，回滚并发异常', async () => {
  const f = fixture();
  const create = f.port.create;
  f.port.create = async (a, p, mark) => { const id = await create(a, p, mark); f.agents.get(id)!.status = 'error'; return id; };
  const result = await migrate(f.port, f.agent, [account('claude-1', 0), account('claude-2', 100)], 'live', now);
  assert.equal(result, 'operation_failed');
  assert.equal(f.calls.includes('archive:old'), false); assert.ok(f.calls.includes('archive:new')); assert.ok(f.calls.includes('lb_exception')); assert.equal(f.resume(), true);
  assert.equal(f.agents.get('child')!.labels['paseo.parent-agent-id'], 'old', '子会话改挂已回滚');
});

async function switchingFixture(t: { after(cleanup: () => Promise<void>): void }) {
  const f = fixture();
  const directory = await mkdtemp(join(tmpdir(), 'switch-journal-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'switches.json');
  const journal = new MigrationJournal(path);
  f.port.journal = journal;
  f.agent.pendingPermissions = [{ kind: 'question' }];
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  f.port.notify = async (event, data) => { events.push({ event, data }); };
  let status: Awaited<ReturnType<ProviderSwitchPort['inspect']>> = 'queued';
  const switchPort: ProviderSwitchPort = {
    prepare: async () => 10,
    save: (id, attempt) => journal.saveSwitch(id, attempt),
    submit: async (_agent, attempt) => {
      assert.equal(journal.get('old')?.switch?.messageId, attempt.messageId);
      assert.equal(attempt.waitingForAnswer, true);
      return 'queued';
    },
    inspect: async () => status,
    withdraw: async (_id, messageId) => {
      assert.equal(messageId, journal.get('old')?.switch?.messageId);
      f.calls.push('withdraw');
      status = 'missing';
      return 'withdrawn';
    },
  };
  f.port.switching = switchPort;
  const accounts = [account('claude-1', 0), account('claude-2', 100)];
  const start = () => migrate(f.port, f.agent, accounts, 'live', now);
  return { ...f, journal, path, start, events, accounts, switchPort, status(value: typeof status) { status = value; } };
}

test('待答时先记请求并排队，插件重启后以当前同一会话切换完成', async t => {
  const f = await switchingFixture(t);
  assert.equal(await f.start(), 'switch_pending');
  assert.deepEqual(f.events.map(x => x.event), ['main_switch_queued']);
  assert.equal(f.events[0]?.data.waitingForAnswer, true);
  assert.equal(f.calls.some(call => /^(create|archive):/.test(call)), false);

  const resumed = new MigrationJournal(f.path);
  await resumed.load();
  const record = resumed.get('old')!;
  assert.equal((await reconcileSwitch(f.port, resumed, 'old', record, f.accounts, 'live')).kind, 'pending');
  f.status('committed');
  assert.equal((await reconcileSwitch(f.port, resumed, 'old', record, f.accounts, 'live')).kind, 'completed');
  assert.equal(f.events.at(-1)?.event, 'main_provider_switched');
  assert.equal(f.events.at(-1)?.data.method, 'provider_switch');
  assert.equal(f.events.at(-1)?.data.newAgentId, 'old');
  assert.equal(f.agents.get('child')?.labels['paseo.parent-agent-id'], 'old');
  assert.equal(f.resume(), true);
  assert.equal(resumed.get('old'), undefined);
});

test('额度恢复或用户撤销时取消这一条切换，不新建会话', async t => {
  for (const cause of ['recovered', 'manual', 'user_withdrew'] as const) {
    const f = await switchingFixture(t);
    assert.equal(await f.start(), 'switch_pending');
    const record = f.journal.get('old')!;
    if (cause === 'recovered') f.accounts[0]!.fiveHour!.remainingPct = 1;
    else if (cause === 'manual') f.agent.labels['dsh.lb'] = 'manual';
    else f.status('missing');
    assert.deepEqual(await reconcileSwitch(f.port, f.journal, 'old', record, f.accounts, 'live', record.switch!.deadline + 1), { kind: 'cancelled' });
    assert.equal(f.calls.includes('withdraw'), cause !== 'user_withdrew');
    assert.equal(f.events.at(-1)?.event, 'main_switch_cancelled');
    assert.equal(f.events.at(-1)?.data.reason, cause);
    assert.equal(f.calls.some(call => /^(create|archive):/.test(call)), false);
    assert.equal(f.journal.get('old'), undefined);
  }
});

test('排队超时或失败须先撤回，拒绝须确认队列和切换标记，才可改走新建', async t => {
  for (const state of ['timeout', 'failed', 'rejected'] as const) {
    const f = await switchingFixture(t);
    if (state === 'rejected') f.switchPort.submit = async () => 'rejected';
    assert.equal(await f.start(), 'switch_pending');
    if (state === 'failed') f.status('held');
    if (state === 'rejected') f.status('missing');

    const record = f.journal.get('old')!;
    const result = await reconcileSwitch(f.port, f.journal, 'old', record, f.accounts, 'live', record.switch!.deadline + 1);
    assert.deepEqual(result, { kind: 'fallback', reason: `switch_${state}` });
    assert.equal(f.calls.includes('withdraw'), state !== 'rejected');
    if (result.kind !== 'fallback') assert.fail('待处理的回退记录');
    assert.equal(await migrate(f.port, f.agent, f.accounts, 'live', now, result.reason), 'migrated');
    assert.equal(f.events.at(-1)?.data.method, 'new_session');
    assert.equal(f.events.at(-1)?.data.fallbackReason, `switch_${state}`);
  }
});

test('正在派发或提交未知时保留待审，不新建会话', async t => {
  for (const state of ['dispatching', 'unknown'] as const) {
    const f = await switchingFixture(t);
    f.switchPort.submit = async () => { throw Error('连接断开'); };
    assert.equal(await f.start(), 'switch_pending');
    const record = f.journal.get('old')!;
    f.status(state);
    assert.equal((await reconcileSwitch(f.port, f.journal, 'old', record, f.accounts, 'live', record.switch!.deadline + 1)).kind, 'review');
    assert.equal(f.calls.includes('withdraw'), false);
    assert.equal(f.journal.get('old')?.state, 'needs_review');
    assert.equal(f.events.at(-1)?.event, 'lb_exception');
  }
});

test('守护进程核验 Provider、切换标记及与请求关联的首次用户消息', async t => {
  const f = await switchingFixture(t);
  assert.equal(await f.start(), 'switch_pending');
  const attempt = f.journal.get('old')!.switch!;
  let provider = 'claude-2';
  let promptId = 'another-message';
  const queue: unknown[] = [];
  const client = {
    listAgentQueue: async () => ({ held: false, items: queue }),
    fetchAgent: async () => ({ agent: { provider } }),
    fetchAgentTimeline: async () => ({
      entries: [
        { seqStart: 11, seqEnd: 11, item: { type: 'provider_switch', fromProvider: 'claude-1', toProvider: 'claude-2' } },
        { seqStart: 12, seqEnd: 12, item: { type: 'user_message', clientMessageId: promptId } },
      ],
    }),
  };
  const port = providerSwitchPort(client as never, f.journal);
  assert.equal(await port.inspect('old', attempt), 'unknown');
  promptId = attempt.messageId;
  assert.equal(await port.inspect('old', attempt), 'committed');
  provider = 'claude-1';
  assert.equal(await port.inspect('old', attempt), 'unknown');
});

test('撤回时已开始派发则继续读回，随后确认同一会话切换', async t => {
  const f = await switchingFixture(t);
  assert.equal(await f.start(), 'switch_pending');
  const record = f.journal.get('old')!;
  f.switchPort.withdraw = async () => 'already_dispatching';
  assert.equal((await reconcileSwitch(f.port, f.journal, 'old', record, f.accounts, 'live', record.switch!.deadline)).kind, 'pending');
  assert.equal(f.journal.get('old')?.switch?.withdrawal, 'timeout');
  f.status('committed');
  assert.equal((await reconcileSwitch(f.port, f.journal, 'old', f.journal.get('old')!, f.accounts, 'live')).kind, 'completed');
  assert.equal(f.events.at(-1)?.event, 'main_provider_switched');
  assert.equal(f.calls.some(call => call.startsWith('create:')), false);
});
