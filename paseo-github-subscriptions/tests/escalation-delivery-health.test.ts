import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DELIVERY_ALERT_THRESHOLD, DeliveryHealth, deliveryFailureOf } from '../server/modules/answer-escalation/delivery-health.ts';
import { EscalationRuntime } from '../server/modules/answer-escalation/runtime.ts';

function health() {
  const logs: string[] = [];
  return { logs, health: new DeliveryHealth(line => logs.push(line)) };
}

test('连续投递失败：默认阈值 3 次，未达到阈值不告警', () => {
  assert.equal(DELIVERY_ALERT_THRESHOLD, 3);
  const { health: h, logs } = health();
  h.failed('fp1', { httpStatus: 500 });
  h.failed('fp1', { httpStatus: 500 });
  assert.equal(h.alert(), null);
  assert.deepEqual(logs, []);
  h.failed('fp1', { httpStatus: 500 });
  assert.equal(h.alert(), 'Webhook 已连续 3 次投递失败（最近一次：HTTP 500）');
});

test('401 和 403 写鉴权被拒绝的文案，次数随失败增加', () => {
  for (const status of [401, 403]) {
    const { health: h } = health();
    for (let i = 0; i < 4; i++) h.failed('fp1', { httpStatus: status });
    assert.equal(h.alert(), `Webhook 鉴权被拒绝（HTTP ${status}），已连续 4 次投递失败，请在升级通知中更换鉴权信息`);
  }
});

test('网络错误：没有状态码时写“网络错误”；文案按最近一次失败', () => {
  const { health: h } = health();
  h.failed('fp1', { httpStatus: 401 });
  h.failed('fp1', { httpStatus: 401 });
  h.failed('fp1', deliveryFailureOf(new TypeError('fetch failed')));
  assert.equal(h.alert(), 'Webhook 已连续 3 次投递失败（最近一次：网络错误）');
  assert.deepEqual(deliveryFailureOf(Object.assign(new Error('Webhook HTTP 401'), { httpStatus: 401 })), { httpStatus: 401 });
});

test('只在第一次达到阈值时写一行日志，日志中没有地址和鉴权头', () => {
  const { health: h, logs } = health();
  for (let i = 0; i < 6; i++) h.failed('fp1', { httpStatus: 401 });
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /鉴权被拒绝（HTTP 401），已连续 3 次/);
  assert.doesNotMatch(logs[0]!, /http:|https:|fp1/);
  // 清除后再次达到阈值，重新写一行。
  h.clear();
  for (let i = 0; i < 3; i++) h.failed('fp1', { httpStatus: 401 });
  assert.equal(logs.length, 2);
});

test('投递成功或更换 webhook 后清除告警；凭据指纹变化时重新计数', () => {
  const { health: h } = health();
  for (let i = 0; i < 3; i++) h.failed('fp1', { httpStatus: 401 });
  assert.notEqual(h.alert(), null);
  h.clear();
  assert.equal(h.alert(), null);
  h.failed('fp1', { httpStatus: 401 });
  h.failed('fp1', { httpStatus: 401 });
  h.failed('fp2', { httpStatus: 401 });
  assert.equal(h.alert(), null, '换了凭据后重新计数');
});

/** 运行时：替换全局 fetch，webhook 按需返回 401 或 200，经网页提问入口触发真实投递流程。 */
async function runtimeFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'esc-health-'));
  const state = { status: 401, hits: 0 };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => { state.hits++; return new Response(null, { status: state.status }); }) as typeof fetch;
  const logs: string[] = [];
  const stored: Array<{ url: string; auth: string }> = [];
  const subscription = { subscribe: () => () => {}, release: async () => {} };
  const paseo = {
    workspaces: { list: async () => ({ entries: [], subscription }) },
    agents: { list: async () => ({ entries: [], subscription }), ref: () => ({ refresh: async () => null, current: () => null }) },
  };
  const settings = { enabled: true, timezone: 'Asia/Singapore', immediate: [{ days: 'daily' as const, from: '00:00', to: '23:59' }], delayMinutes: 0 };
  const runtime = new EscalationRuntime({
    directory: dir,
    machineName: 'test',
    section: { timezone: 'Asia/Singapore', immediate: settings.immediate, delayMinutes: 0, newObjects: false, quotaAlerts: { enabled: false }, channel: 'webhook', target: { workspaceLabel: '幕僚长', agentLabels: { role: 'coordinator' } } },
    settings: { read: () => settings, update: (patch: Partial<typeof settings>) => Object.assign(settings, patch), error: () => null } as never,
    server: { addHook: () => () => {} } as never,
    daemon: { ready: async () => ({ paseo, client: {} }) } as never,
    roles: { read: async () => ({ pinned: new Set<string>(), archived: new Set<string>() }) } as never,
    credentials: async () => ({ url: 'http://127.0.0.1:9/hook', auth: 'X-Test: test-secret' }), // scan-allow
    storeCredentials: async credentials => { stored.push(credentials); },
    log: line => logs.push(line),
  });
  await runtime.start();
  let n = 0;
  const ask = () => runtime.enqueueExternal({
    id: `browser:q${++n}`, sessionId: `s${n}`, fingerprint: `fp${n}`, source: 'browser', title: '网页会话', at: new Date().toISOString(),
    state: 'pending', reason: '等待回答', prompts: [{ question: `问题 ${n}`, header: '问题', multiSelect: false, allowOther: true, options: [] }],
  } as never);
  const waitHits = async (count: number) => { for (let i = 0; i < 200 && state.hits < count; i++) await new Promise(r => setTimeout(r, 10)); assert.ok(state.hits >= count, `webhook 收到 ${state.hits} 次请求`); await new Promise(r => setTimeout(r, 20)); };
  return { runtime, state, logs, stored, settings, ask, waitHits, done: async () => { await runtime.stop(); globalThis.fetch = originalFetch; await rm(dir, { recursive: true, force: true }); } };
}

test('运行时：webhook 连续 3 次返回 401 时快照 error 告警，下一次投递成功后清除', async () => {
  const f = await runtimeFixture();
  try {
    for (let i = 1; i <= 2; i++) { f.ask(); await f.waitHits(i); }
    assert.equal((await f.runtime.snapshot()).error, null);
    f.ask(); await f.waitHits(3);
    const snapshot = await f.runtime.snapshot();
    assert.equal(snapshot.status, 'running');
    assert.equal(snapshot.error, 'Webhook 鉴权被拒绝（HTTP 401），已连续 3 次投递失败，请在升级通知中更换鉴权信息');
    assert.equal(f.logs.filter(line => line.includes('鉴权被拒绝')).length, 1);
    assert.ok(f.logs.every(line => !line.includes('127.0.0.1') && !line.includes('test-secret')));
    f.state.status = 200;
    const hits = f.state.hits;
    f.ask(); await f.waitHits(hits + 1);
    assert.equal((await f.runtime.snapshot()).error, null);
  } finally { await f.done(); }
});

test('运行时：测试通知发送成功后清除告警', async () => {
  const f = await runtimeFixture();
  try {
    for (let i = 1; i <= 3; i++) { f.ask(); await f.waitHits(i); }
    assert.match((await f.runtime.snapshot()).error ?? '', /HTTP 401/);
    const snapshot = await f.runtime.snapshot();
    assert.equal(snapshot.channel, 'webhook');
    assert.equal(snapshot.target, null, 'webhook 通道没有幕僚长目标');
    f.state.status = 200;
    assert.equal((await f.runtime.testWebhook()).sent, true);
    assert.equal(f.state.hits, 4, 'webhook 通道的测试通知仍发到 webhook');
    assert.equal((await f.runtime.snapshot()).error, null);
  } finally { await f.done(); }
});

test('运行时：在界面更换 webhook 后清除告警', async () => {
  const f = await runtimeFixture();
  try {
    for (let i = 1; i <= 3; i++) { f.ask(); await f.waitHits(i); }
    assert.match((await f.runtime.snapshot()).error ?? '', /HTTP 401/);
    await f.runtime.configureWebhook({ url: 'https://hook.example.test/new', auth: 'X-Test: new-secret' }); // scan-allow
    assert.deepEqual(f.stored.map(item => item.url), ['https://hook.example.test/new']); // scan-allow
    assert.equal((await f.runtime.snapshot()).error, null);
  } finally { await f.done(); }
});

test('运行时：升级通知开关关闭时快照不显示投递告警', async () => {
  const f = await runtimeFixture();
  try {
    for (let i = 1; i <= 3; i++) { f.ask(); await f.waitHits(i); }
    assert.match((await f.runtime.snapshot()).error ?? '', /HTTP 401/);
    // 设置文件中的开关被改为关闭（不经过 configure）：只隐藏，不清除计数。
    f.settings.enabled = false;
    assert.equal((await f.runtime.snapshot()).error, null);
    f.settings.enabled = true;
    assert.match((await f.runtime.snapshot()).error ?? '', /已连续 3 次/);
  } finally { await f.done(); }
});

test('运行时：在界面关闭升级通知时清除告警，重新打开后从 0 开始计数', async () => {
  const f = await runtimeFixture();
  try {
    for (let i = 1; i <= 3; i++) { f.ask(); await f.waitHits(i); }
    assert.match((await f.runtime.snapshot()).error ?? '', /HTTP 401/);
    const closed = await f.runtime.configure({ enabled: false });
    assert.equal(closed.enabled, false);
    assert.equal(closed.status, 'stopped');
    assert.equal(closed.error, null);
    const reopened = await f.runtime.configure({ enabled: true });
    assert.equal(reopened.error, null, '重新打开后不带旧计数');
    // 重新打开后再失败 1 次：计数是 1，不是 4，不告警。
    const hits = f.state.hits;
    f.ask(); await f.waitHits(hits + 1);
    assert.equal((await f.runtime.snapshot()).error, null);
  } finally { await f.done(); }
});
