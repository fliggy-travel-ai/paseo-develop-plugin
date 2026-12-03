import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNotifier } from '../server/modules/dispatch-finalize/notifier.ts';
import { EscalationSectionSchema } from '../server/modules/answer-escalation/config.ts';
import type { AgentChannelHost } from '../server/modules/answer-escalation/agent-channel.ts';
import { startModules } from '../server/core/modules.ts';

/** 收尾、容量和换号通知器的连续投递失败告警。 */

const chiefWorkspace = { id: 'w-chief', labels: ['幕僚长'], archivedAt: null };
const chief = { id: 'chief', workspaceId: 'w-chief', labels: { role: 'coordinator' }, archivedAt: null, createdAt: '2026-12-01T00:00:00Z' };

/** 可切换的幕僚长主机：missing 时找不到目标会话，failSend 时发送报错（结果未知）。 */
function switchableHost() {
  const mode = { missing: false, failSend: false };
  const sent: string[] = [];
  const host: AgentChannelHost = {
    workspaces: async () => [chiefWorkspace],
    agents: async () => mode.missing ? [] : [chief],
    readAgent: async () => mode.missing ? null : chief,
    send: async (_agentId, _text, messageId) => { if (mode.failSend) throw new Error('SEND_FAILED'); sent.push(messageId); },
    close: async () => {},
  } as AgentChannelHost;
  return { host, mode, sent };
}

async function fixture(value: unknown, options: { subject?: string; open?: () => Promise<AgentChannelHost> } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'notifier-health-'));
  const logs: string[] = [];
  const machine = { machine: 'macmini', section: () => ({ ok: true, value: EscalationSectionSchema.parse(value) }) } as never;
  const notifier = await createNotifier(machine, dir, { subject: options.subject ?? '收尾通知', log: line => logs.push(line), ...(options.open ? { open: options.open } : {}) });
  let n = 0;
  const send = () => notifier.send('main_finalized', { agentId: 'main', ok: true }, `finalize:main:${++n}`);
  return { notifier, logs, send, done: async () => { notifier.stop(); await rm(dir, { recursive: true, force: true }); } };
}

test('幕僚长通道：找不到目标连续 3 次后告警，送达后告警消失', async () => {
  const h = switchableHost();
  h.mode.missing = true;
  const f = await fixture({ channel: 'paseo-agent' }, { open: async () => h.host });
  try {
    await f.send(); await f.send();
    assert.equal(f.notifier.alert(), null, '未达到阈值不告警');
    await f.send();
    assert.equal(f.notifier.alert(), '收尾通知已连续 3 次投递失败（最近一次：找不到幕僚长会话）');
    assert.equal(f.logs.length, 1, '第一次达到阈值时写一行日志');
    h.mode.missing = false;
    await f.send();
    assert.ok(h.sent.includes('finalize:main:4'));
    assert.equal(f.notifier.alert(), null, '送达后清除');
  } finally { await f.done(); }
});

test('幕僚长通道：发送报错（结果未知）也计入连续失败，不重发', async () => {
  const h = switchableHost();
  h.mode.failSend = true;
  const f = await fixture({ channel: 'paseo-agent' }, { subject: '容量和换号通知', open: async () => h.host });
  try {
    for (let i = 0; i < 3; i++) await f.send();
    assert.equal(f.notifier.alert(), '容量和换号通知已连续 3 次投递失败（最近一次：发给幕僚长会话失败）');
    assert.deepEqual(h.sent, []);
  } finally { await f.done(); }
});

test('幕僚长通道：容量事件只记录，不计入失败，也不清除告警', async () => {
  const h = switchableHost();
  h.mode.missing = true;
  const f = await fixture({ channel: 'paseo-agent' }, { subject: '容量和换号通知', open: async () => h.host });
  try {
    for (let i = 0; i < 3; i++) await f.send();
    const alert = f.notifier.alert();
    assert.ok(alert);
    await f.notifier.send('capacity', { available: 1 }, 'capacity:1');
    assert.equal(f.notifier.alert(), alert);
  } finally { await f.done(); }
});

test('webhook 通道：读不到凭据算投递失败，告警提示去升级通知检查设置', async () => {
  const f = await fixture({ channel: 'webhook' });
  try {
    for (let i = 0; i < 3; i++) await f.send();
    assert.equal(f.notifier.alert(), '收尾通知的 Webhook 凭据读取失败，已连续 3 次投递失败，请在升级通知中检查 Webhook 设置');
  } finally { await f.done(); }
});

test('webhook 通道：鉴权被拒绝连续 3 次告警，恢复送达后清除；告警和日志不含地址和鉴权头', async () => {
  let status = 401;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('{}', { status })) as typeof fetch;
  process.env.NOTIFIER_HEALTH_TEST_URL = 'https://hook.invalid/notify';
  process.env.NOTIFIER_HEALTH_TEST_AUTH = 'Authorization: Bearer test-value'; // scan-allow
  const f = await fixture({ channel: 'webhook', webhook: { urlEnv: 'NOTIFIER_HEALTH_TEST_URL', authEnv: 'NOTIFIER_HEALTH_TEST_AUTH' } });
  try {
    for (let i = 0; i < 3; i++) await f.send();
    const alert = f.notifier.alert();
    assert.equal(alert, '收尾通知的 Webhook 鉴权被拒绝（HTTP 401），已连续 3 次投递失败，请在升级通知中更换鉴权信息');
    assert.doesNotMatch(`${alert}\n${f.logs.join('\n')}`, /hook\.invalid|Bearer|test-value/);
    status = 200;
    await f.send();
    assert.equal(f.notifier.alert(), null);
  } finally {
    await f.done();
    globalThis.fetch = realFetch;
    delete process.env.NOTIFIER_HEALTH_TEST_URL; delete process.env.NOTIFIER_HEALTH_TEST_AUTH;
  }
});

test('modules.status：运行中模块返回告警，关闭或出错的模块不返回；读告警出错不影响其他字段', () => {
  let current: string | null = '收尾通知已连续 3 次投递失败（最近一次：找不到幕僚长会话）';
  const handlers = new Map<string, () => Promise<unknown>>();
  const server = { handle: (contract: { name: string }, handler: () => Promise<unknown>) => { handlers.set(contract.name, handler); } } as never;
  const listeners = { on: () => {}, off: () => {} };
  const definitions = [
    { id: 'dispatch.finalize', label: '主会话收尾', defaultEnabled: false, appliesTo: () => true, register: (context: { alert(read: () => string | null): void }) => { context.alert(() => current); } },
    { id: 'capacity.mainSessions', label: '主会话容量', defaultEnabled: false, appliesTo: () => true, register: (context: { alert(read: () => string | null): void }) => { context.alert(() => '不应显示'); } },
    { id: 'broken', label: '坏模块', defaultEnabled: true, appliesTo: () => true, register: (context: { alert(read: () => string | null): void; fail(error: unknown): void }) => { context.alert(() => { throw new Error('读取失败'); }); } },
  ];
  const logs: string[] = [];
  const host = startModules(definitions as never, {
    server, instance: { role: 'main', legacy: false } as never, services: {} as never, stateDirectory: '/tmp/none', baseDirectory: '/tmp/none',
    machine: { path: 'machine.json', source: 'file', errors: [], modules: { 'dispatch.finalize': true, 'capacity.mainSessions': false }, section: () => ({ ok: true, value: {} }) } as never,
    process: listeners, log: line => logs.push(line),
  });
  const byId = () => Object.fromEntries(host.status().modules.map(m => [m.id, m]));
  assert.equal(byId()['dispatch.finalize']!.alert, current);
  assert.equal(byId()['capacity.mainSessions']!.state, 'off');
  assert.equal(byId()['capacity.mainSessions']!.alert, undefined, '模块关闭时告警跟随开关不显示');
  assert.equal(byId()['broken']!.alert, undefined);
  assert.equal(byId()['broken']!.state, 'running');
  assert.ok(logs.some(line => line.includes('坏模块读取告警失败')));
  current = null;
  assert.equal(byId()['dispatch.finalize']!.alert, undefined, '恢复后不再返回');
});
