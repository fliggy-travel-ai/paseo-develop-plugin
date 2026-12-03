import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import manifest from '../package.json' with { type: 'json' };
import { CallTiming } from '../server/core/call-timing.ts';
import { startModules, type StartOptions } from '../server/core/modules.ts';
import { BUILD_SDK_VERSION, compatibilityObservation, sawProtocolFailure } from '../server/modules/ops-host-compatibility/index.ts';
import { REGISTRATION_REMINDER_INTERVAL_MS, remindRegistration, reminderCandidates } from '../server/modules/task-overview-registry/registration-reminders.ts';
import { agentMessage } from '../server/modules/answer-escalation/agent-channel.ts';
import { deliveryClass } from '../server/notify/routing.ts';
import { ModulesSnapshotSchema } from '../shared/modules.ts';

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test('宿主版本与 SDK 比较，协议失败也告警，同一版本观察期只告警一次', () => {
  for (const dependency of ['@getpaseo/client', '@getpaseo/plugin', '@getpaseo/protocol'] as const) {
    assert.equal(BUILD_SDK_VERSION, manifest.dependencies[dependency]);
  }
  const empty = { version: '', previousVersion: '', sdkVersion: '', key: '', warned: false };
  const first = compatibilityObservation(empty, '0.18.2', '0.19.0', false);
  assert.equal(first.alert, true);
  assert.equal(first.next.previousVersion, '0.19.0');
  const warned = { ...first.next, warned: true };
  assert.deepEqual(compatibilityObservation(warned, '0.18.2', '0.19.0', true), { next: warned, alert: false });

  const upgraded = compatibilityObservation(warned, '0.19.0', '0.19.0', false);
  assert.equal(upgraded.alert, false);
  assert.equal(upgraded.next.previousVersion, '0.18.2');
  assert.notEqual(upgraded.next.key, first.next.key);
  assert.equal(compatibilityObservation(upgraded.next, '0.19.0', '0.19.0', true).alert, true);
  assert.equal(compatibilityObservation(upgraded.next, '0.18.2', '0.19.0', false).alert, true);
});

test('协议校验日志有时间边界，幕僚长通知保持一行', () => {
  const timestamp = '2026-01-01T00:00:00Z';
  const logs = [{ timestamp, message: 'Message validation failed { msgType: "usage" }' }];
  assert.equal(sawProtocolFailure(logs, Date.parse(timestamp)), true);
  assert.equal(sawProtocolFailure(logs, Date.parse(timestamp) + 1), false);
  assert.equal(sawProtocolFailure([{ timestamp, message: '读取用量超时' }], Date.parse(timestamp)), false);
  assert.equal(deliveryClass('host_compatibility', false, false), 'grok');
  const text = agentMessage({
    event: 'host_compatibility', agentId: '', data: { machine: '验收主机', previousVersion: '0.18.2', hostVersion: '0.19.0', sdkVersion: '0.19.0', protocolFailure: true },
  } as Parameters<typeof agentMessage>[0]);
  assert.match(text, /^【升级通知】宿主 Paseo 兼容性告警 · 验收主机 · 宿主 0\.18\.2 → 0\.19\.0/);
  assert.match(text, /协议校验失败.*额度.*会话事件/);
  assert.equal(text.includes('\n'), false);
});

test('超过五秒的进行中调用立即告警一次，完成时更新耗时', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let ms = 0;
  const warnings: string[] = [];
  const timing = new CallTiming(call => warnings.push(`${call.name} ${call.durationMs}`), () => new Date(0), () => ms);
  await timing.run('hook', 'fast', () => { ms = 5000; });
  assert.equal(warnings.length, 0);
  const work = deferred<string>();
  const result = timing.run('task', 'slow', () => work.promise);
  ms += 5001;
  context.mock.timers.tick(5001);
  assert.deepEqual(warnings, ['slow 5001']);
  assert.equal(timing.lastSlowCall?.durationMs, 5001);
  ms += 1000;
  work.resolve('done');
  assert.equal(await result, 'done');
  assert.equal(timing.lastSlowCall?.durationMs, 6001);
  assert.equal(warnings.length, 1);
});

test('纯观测钩子先回执，前置钩子保留结果和错误，停止等待已开始的工作', async () => {
  const hooks = new Map<string, () => unknown>();
  const work = deferred<void>();
  let started = false;
  const host = startModules([{
    label: '测试模块', id: 'test', defaultEnabled: true, appliesTo: () => true,
    backgroundHooks: ['agent.archive.after'],
    register({ server }) {
      server.addHook('agent.archive.after', async () => { started = true; await work.promise; });
      server.addHook('agent.create.before', async ({ request }) => request);
      server.addHook('agent.open.before', () => { throw new Error('保留前置错误'); });
    },
  }], {
    server: { handle() {}, addHook(name: string, handler: () => unknown) { hooks.set(name, handler); return () => {}; } },
    instance: { role: 'main', legacy: true },
    machine: { path: 'test.json', source: 'default', modules: {}, errors: [] },
  } as unknown as StartOptions<unknown>);
  try {
    assert.equal(hooks.get('agent.archive.after')!(), undefined);
    assert.equal(started, false);
    await nextTurn();
    assert.equal(started, true);
    const request = { title: '保留原请求' };
    const transform = hooks.get('agent.create.before') as (arg: { request: unknown }) => Promise<unknown>;
    assert.equal(await transform({ request }), request);
    await assert.rejects(async () => hooks.get('agent.open.before')!(), /保留前置错误/);
    assert.equal(ModulesSnapshotSchema.safeParse(host.status()).success, true);
    let stopped = false;
    const cleanup = host.dispose().then(() => { stopped = true; });
    await nextTurn();
    assert.equal(stopped, false);
    work.resolve();
    await cleanup;
  } finally {
    work.resolve();
    await host.dispose();
  }
});

test('标题或本机、跨主机派发都能识别候选，标题不会把同工作区子会话当主会话', () => {
  assert.equal(REGISTRATION_REMINDER_INTERVAL_MS, 3_600_000);
  const agents = [
    { id: 'title', workspaceId: 'main-workspace' },
    { id: 'child', workspaceId: 'main-workspace', parentAgentId: 'title' },
    { id: 'successor', workspaceId: 'main-workspace', parentAgentId: 'archived' },
    { id: 'local-parent', workspaceId: 'other' },
    { id: 'local-child', workspaceId: 'other', parentAgentId: 'local-parent', archivedAt: '2026-01-01' },
    { id: 'fleet-parent', workspaceId: 'other' },
    { id: 'wrong-host', workspaceId: 'other' },
    { id: 'chief', workspaceId: 'main-workspace', labels: { role: 'chief-of-staff' } },
    { id: 'archived', workspaceId: 'main-workspace', archivedAt: '2026-01-01' },
  ];
  const selected = reminderCandidates({ hostId: 'local', agents }, [{ id: 'main-workspace', name: '验收主会话' }], [{
    hostId: 'remote',
    agents: [
      { id: 'remote-child', labels: { 'paseo.parent-server-id': 'local', 'paseo.parent-agent-id': 'fleet-parent' } },
      { id: 'unrelated', parentAgentId: 'wrong-host' },
    ],
  }]);
  assert.deepEqual(selected.map(agent => agent.id), ['title', 'successor', 'local-parent', 'fleet-parent']);
});

test('成功登记不提醒，缺标签或换人未接手时提醒一次，未知回执跨巡检去重', async () => {
  const ledger = new Set<string>();
  const read = async () => ({ mainAgentId: 'current', hostId: 'local', workspaceId: 'workspace' });
  const sent: string[] = [];
  const ports = {
    seen: (id: string) => ledger.has(id), read, remember: (id: string) => { ledger.add(id); }, stopped: () => false,
    send: async (id: string, text: string) => { assert.equal(text.includes('\n'), false); sent.push(id); throw new Error('结果未知'); },
  };
  const current = { id: 'current', workspaceId: 'workspace', labels: { role: 'main', need: '51' } };
  await remindRegistration(current, 'local', ports);
  assert.deepEqual(sent, []);
  await assert.rejects(remindRegistration({ ...current, labels: { role: 'main', issue: '51' } }, 'local', ports), /结果未知/);
  const successor = { ...current, id: 'successor' };
  await assert.rejects(remindRegistration(successor, 'local', ports), /结果未知/);
  await remindRegistration(successor, 'local', ports);
  assert.deepEqual(sent, ['current', 'successor']);
});
