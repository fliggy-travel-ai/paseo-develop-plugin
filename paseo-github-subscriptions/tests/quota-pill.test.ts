import test from 'node:test';
import assert from 'node:assert/strict';
import type { QuotaWait } from '../shared/claude-accounts.ts';
import { installTsxAndReactNativeHooks } from './ui/presence-panel.ts';

installTsxAndReactNativeHooks();
const { quotaPillLabel, quotaWaitHint } = await import('../client/quota-resume/format.ts');
const { createQuotaWaitsStore } = await import('../client/quota-resume/waits-store.ts');
const { createQuotaPills, QUOTA_PILL_ID } = await import('../client/quota-resume/pills.ts');
const { registerQuotaResume } = await import('../client/quota-resume/register.tsx');

const now = Date.parse('2026-12-01T10:00:00Z');
const wait = (patch: Partial<QuotaWait> = {}): QuotaWait => ({ agentId: 'a1', phase: 'waiting', retryAt: now + (2 * 60 + 5) * 60_000, autoResume: true, ...patch });
const flush = () => new Promise(resolve => setImmediate(resolve));

test('标签文字：倒计时、未开自动继续、正在继续、等待恢复', () => {
  assert.equal(quotaPillLabel(wait(), now), '额度 · 2小时05分后继续');
  assert.equal(quotaPillLabel(wait({ retryAt: now + 30_000 }), now), '额度 · 1分后继续');
  assert.equal(quotaPillLabel(wait({ retryAt: now + 45 * 60_000 + 1 }), now), '额度 · 46分后继续');
  assert.equal(quotaPillLabel(wait({ autoResume: false }), now), '额度 · 未开自动继续');
  assert.equal(quotaPillLabel(wait({ phase: 'resuming' }), now), '额度 · 正在继续');
  assert.equal(quotaPillLabel(wait({ phase: 'checking', retryAt: null }), now), '额度 · 等待恢复');
  assert.equal(quotaPillLabel(wait({ retryAt: now - 1 }), now), '额度 · 等待恢复');
  assert.equal(quotaWaitHint(wait(), now), '预计 2小时 05分 00秒后检查并继续');
  assert.match(quotaWaitHint(wait({ autoResume: false }), now), /^已关闭，这个会话不会自动继续/);
});

test('标签文字：已恢复但未开自动继续；只有原文时间时写“预计 X 后恢复”', () => {
  const due = wait({ phase: 'recovered', retryAt: now - 60_000 });
  assert.equal(quotaPillLabel({ ...due, autoResume: false }, now), '额度 · 已恢复，未开自动继续');
  assert.equal(quotaPillLabel(due, now), '额度 · 正在继续');
  assert.match(quotaWaitHint({ ...due, autoResume: false }, now), /^额度已恢复。开启后 30 秒内检查会话并继续/);
  assert.equal(quotaWaitHint(due, now), '额度已恢复，30 秒内检查会话并继续');
  const estimated = wait({ phase: 'estimated' });
  assert.equal(quotaPillLabel(estimated, now), '额度 · 预计 2小时05分后恢复');
  assert.equal(quotaPillLabel({ ...estimated, autoResume: false }, now), '额度 · 未开自动继续');
  assert.equal(quotaPillLabel({ ...estimated, retryAt: now - 1 }, now), '额度 · 等待恢复');
  assert.match(quotaWaitHint(estimated, now), /^额度预计 2小时 05分 00秒后恢复（按消息中的时间估算）/);
  assert.doesNotMatch(quotaPillLabel(estimated, now), /后继续/);
});

function fakeRpc(initial: QuotaWait[]) {
  const state = { waits: initial, enabled: new Map<string, boolean>(), failWaits: false, failSet: false, calls: [] as string[] };
  const rpc = async (contract: { name: string }, input: any) => {
    state.calls.push(contract.name);
    if (contract.name === 'claude-accounts.quota-waits') {
      if (state.failWaits) throw new Error('插件未响应');
      return { waits: state.waits.map(item => ({ ...item, autoResume: state.enabled.get(item.agentId) ?? item.autoResume })) };
    }
    if (contract.name === 'claude-accounts.quota-wait-status') {
      const found = state.waits.find(item => item.agentId === input.agentId);
      return { wait: found ? { ...found, autoResume: state.enabled.get(found.agentId) ?? found.autoResume } : null };
    }
    if (contract.name === 'claude-accounts.set-auto-resume') {
      if (state.failSet) throw new Error('写入失败');
      state.enabled.set(input.agentId, input.enabled);
      return { enabled: input.enabled };
    }
    if (contract.name === 'modules.status') return { modules: [{ id: 'usage.claudeAccounts', state: 'running' }] };
    throw new Error(`未知 RPC ${contract.name}`);
  };
  return { state, rpc };
}

function fakePillHost(workspaces: Record<string, string | null> = { a1: 'ws-1', a2: 'ws-2' }) {
  const pills = new Map<string, { workspaceId: string; label?: string; removed: boolean; id: string }>();
  const host = {
    paseo: { agents: { ref: (agentId: string) => ({ id: agentId, workspaceId: workspaces[agentId] ?? null, refresh: async () => null }) } },
    addComposerPill(entry: { id: string; agentId: string; workspaceId: string; button: { label?: string } }) {
      const pill = { workspaceId: entry.workspaceId, label: entry.button.label, removed: false, id: entry.id };
      pills.set(entry.agentId, pill);
      return { update(patch: { label?: string }) { if (!pill.removed && patch.label) pill.label = patch.label; }, remove() { pill.removed = true; } };
    },
  };
  const visible = () => Object.fromEntries([...pills].filter(([, pill]) => !pill.removed).map(([agentId, pill]) => [agentId, pill.label]));
  return { host, pills, visible };
}

test('等待状态的会话显示标签，改标签文字；会话不再等额度时移除；清理时全部移除', async () => {
  const fake = fakeRpc([wait(), wait({ agentId: 'a2', autoResume: false })]);
  const store = createQuotaWaitsStore({ rpc: fake.rpc as never });
  const { host, pills, visible } = fakePillHost();
  let clock = now;
  const controller = createQuotaPills(host as never, store, (() => null) as never, { now: () => clock });
  await store.refresh();
  await flush();
  assert.deepEqual(visible(), { a1: '额度 · 2小时05分后继续', a2: '额度 · 未开自动继续' });
  assert.equal(pills.get('a1')!.workspaceId, 'ws-1');
  assert.equal(pills.get('a1')!.id, QUOTA_PILL_ID);

  clock = now + 60 * 60_000;
  await store.refresh();
  assert.equal(visible().a1, '额度 · 1小时05分后继续');

  // a1 已继续：服务端不再返回，标签移除。
  fake.state.waits = [wait({ agentId: 'a2', autoResume: false })];
  await store.refresh();
  assert.deepEqual(visible(), { a2: '额度 · 未开自动继续' });

  controller.dispose();
  store.dispose();
  assert.deepEqual(visible(), {});
});

test('读状态偶发失败保留标签，连续失败三次后清空', async () => {
  const fake = fakeRpc([wait()]);
  const store = createQuotaWaitsStore({ rpc: fake.rpc as never });
  const { host, visible } = fakePillHost();
  const controller = createQuotaPills(host as never, store, (() => null) as never, { now: () => now });
  await store.refresh();
  await flush();
  assert.deepEqual(Object.keys(visible()), ['a1']);
  fake.state.failWaits = true;
  await store.refresh();
  await store.refresh();
  assert.deepEqual(Object.keys(visible()), ['a1']);
  assert.equal(store.getState().error, '插件未响应');
  await store.refresh();
  assert.deepEqual(visible(), {});
  controller.dispose();
  store.dispose();
});

test('会话还没有工作区时先不注册，读到工作区后再注册', async () => {
  const fake = fakeRpc([wait()]);
  const store = createQuotaWaitsStore({ rpc: fake.rpc as never });
  const { host, visible } = fakePillHost({ a1: null });
  let clock = now;
  const controller = createQuotaPills(host as never, store, (() => null) as never, { now: () => clock });
  await store.refresh();
  await flush();
  assert.deepEqual(visible(), {});
  host.paseo.agents.ref = (agentId: string) => ({ id: agentId, workspaceId: 'ws-late', refresh: async () => null });
  clock += 31_000;
  await store.refresh();
  await flush();
  assert.deepEqual(Object.keys(visible()), ['a1']);
  controller.dispose();
  store.dispose();
});

test('开关读写：保存后状态与服务端一致；保存前开始的轮询不覆盖刚改的选择；保存失败抛出且不改状态', async () => {
  const fake = fakeRpc([wait({ autoResume: false })]);
  const store = createQuotaWaitsStore({ rpc: fake.rpc as never });
  await store.refresh();
  assert.equal(store.getState().waits.get('a1')!.autoResume, false);

  // 轮询先开始，返回旧值；保存在它返回前完成。
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const original = fake.rpc;
  const slow = async (contract: { name: string }, input: any) => {
    if (contract.name === 'claude-accounts.quota-waits') {
      const result = await original(contract, input);
      await gate;
      return result;
    }
    return original(contract, input);
  };
  const racing = createQuotaWaitsStore({ rpc: slow as never });
  await racing.refreshAgent('a1');
  const poll = racing.refresh();
  assert.equal(await racing.setAutoResume('a1', true), true);
  release();
  await poll;
  await flush();
  assert.equal(racing.getState().waits.get('a1')!.autoResume, true);
  assert.equal(fake.state.enabled.get('a1'), true);

  fake.state.failSet = true;
  await assert.rejects(store.setAutoResume('a1', false), /写入失败/);
  await flush();
  assert.equal(store.getState().waits.get('a1')!.autoResume, true);
  store.dispose();
  racing.dispose();
});

test('registerQuotaResume：模块运行时同时注册卡片和标签，清理时移除标签', async () => {
  const fake = fakeRpc([wait()]);
  const { host, visible } = fakePillHost();
  const client = {
    ...host,
    rpc: fake.rpc,
    addTimelineTransformer: () => () => {},
    addTimelineRenderer: () => () => {},
  };
  const dispose = registerQuotaResume(client as never, { pollIntervalMs: 60_000 });
  try {
    for (let i = 0; i < 5 && !Object.keys(visible()).length; i += 1) await flush();
    assert.deepEqual(Object.keys(visible()), ['a1']);
  } finally { dispose(); }
  assert.deepEqual(visible(), {});
});

/** 按调用顺序挂起指定 RPC，测试决定返回顺序。 */
function gated(rpc: (contract: { name: string }, input: any) => Promise<any>, names: string[]) {
  const pending: Array<{ name: string; release(): void }> = [];
  const call = async (contract: { name: string }, input: any) => {
    if (!names.includes(contract.name)) return rpc(contract, input);
    const result = await rpc(contract, input);
    await new Promise<void>(resolve => pending.push({ name: contract.name, release: resolve }));
    return result;
  };
  return { call, pending };
}

test('请求序号：较早开始的全量轮询晚返回时，不覆盖较新的单会话读取，标签不重新出现', async () => {
  const fake = fakeRpc([wait()]);
  const gate = gated(fake.rpc, ['claude-accounts.quota-waits']);
  const store = createQuotaWaitsStore({ rpc: gate.call as never });
  const { host, visible } = fakePillHost();
  const controller = createQuotaPills(host as never, store, (() => null) as never, { now: () => now });
  const first = store.refresh();
  await flush();
  gate.pending.shift()!.release();
  await first;
  await flush();
  assert.deepEqual(Object.keys(visible()), ['a1']);

  // 轮询开始时会话还在等额度；返回前会话开始新一轮，单会话读取先返回。
  const stale = store.refresh();
  await flush();
  fake.state.waits = [];
  await store.refreshAgent('a1');
  assert.deepEqual(visible(), {});
  gate.pending.shift()!.release();
  await stale;
  await flush();
  assert.deepEqual(visible(), {});
  assert.equal(store.getState().waits.has('a1'), false);

  controller.dispose();
  store.dispose();
});

test('请求序号：较早开始的单会话读取晚于较新的全量轮询返回时，不采用', async () => {
  const fake = fakeRpc([]);
  const gate = gated(fake.rpc, ['claude-accounts.quota-wait-status']);
  const store = createQuotaWaitsStore({ rpc: gate.call as never });
  const single = store.refreshAgent('a1');
  await flush();
  fake.state.waits = [wait()];
  await store.refresh();
  assert.ok(store.getState().waits.has('a1'));
  gate.pending.shift()!.release();
  await single;
  assert.ok(store.getState().waits.has('a1'), '旧的“不在等额度”结果不采用');
  store.dispose();
});

test('全量轮询不重叠：上一次没结束时，新的调用不另发请求', async () => {
  const fake = fakeRpc([wait()]);
  const gate = gated(fake.rpc, ['claude-accounts.quota-waits']);
  const store = createQuotaWaitsStore({ rpc: gate.call as never });
  const one = store.refresh();
  const two = store.refresh();
  assert.equal(one, two);
  await flush();
  assert.equal(fake.state.calls.filter(name => name === 'claude-accounts.quota-waits').length, 1);
  gate.pending.shift()!.release();
  await one;
  const three = store.refresh();
  assert.notEqual(three, one);
  await flush();
  assert.equal(fake.state.calls.filter(name => name === 'claude-accounts.quota-waits').length, 2, '前一次结束后才发下一次');
  gate.pending.shift()!.release();
  await three;
  store.dispose();
});

test('卡片和标签共用状态：任一处切换后，另一处在保存期间立即更新；保存失败恢复原值', async () => {
  const fake = fakeRpc([wait({ autoResume: false })]);
  const gate = gated(fake.rpc, ['claude-accounts.set-auto-resume']);
  const store = createQuotaWaitsStore({ rpc: (async (contract: { name: string }, input: any) => contract.name === 'claude-accounts.retry-status'
    ? { retryAt: now + 3600_000, enabled: fake.state.enabled.get(input.agentId) ?? false }
    : gate.call(contract, input)) as never });
  const { host, visible } = fakePillHost();
  const controller = createQuotaPills(host as never, store, (() => null) as never, { now: () => now });
  await store.refresh();
  await flush();
  assert.equal(visible().a1, '额度 · 未开自动继续');
  // 卡片读取自己的状态，选择写进共享状态。
  const release = store.retain('a1');
  assert.equal(await store.readCard({ agentId: 'a1', text: 'x' }), now + 3600_000);
  assert.equal(store.getState().choices.get('a1'), false);

  let notified = 0;
  const stop = store.subscribe(() => { notified += 1; });
  // 在卡片上勾选：服务端还没确认，标签已更新。
  const saving = store.setAutoResume('a1', true);
  assert.equal(store.getState().choices.get('a1'), true);
  assert.equal(visible().a1, '额度 · 2小时05分后继续');
  assert.ok(notified > 0);
  // 保存期间开始的卡片读取返回旧值，不覆盖。
  await store.readCard({ agentId: 'a1', text: 'x' });
  assert.equal(store.getState().choices.get('a1'), true);
  await flush();
  gate.pending.shift()!.release();
  assert.equal(await saving, true);
  await flush();
  assert.equal(store.getState().waits.get('a1')!.autoResume, true);

  // 在标签上取消，保存失败：两处都恢复为开启。
  fake.state.failSet = true;
  const failing = store.setAutoResume('a1', false);
  assert.equal(store.getState().choices.get('a1'), false);
  await assert.rejects(failing, /写入失败/);
  assert.equal(store.getState().choices.get('a1'), true);
  assert.equal(visible().a1, '额度 · 2小时05分后继续');

  // 会话不再等额度：卡片仍在时保留选择，卡片关掉后删除。
  fake.state.waits = [];
  await store.refresh();
  assert.equal(store.getState().choices.get('a1'), true);
  release();
  assert.equal(store.getState().choices.has('a1'), false);
  stop();
  controller.dispose();
  store.dispose();
});

test('已恢复、未开自动继续的会话保留标签；开启后文字改为正在继续', async () => {
  const fake = fakeRpc([wait({ phase: 'recovered', retryAt: now - 60_000, autoResume: false })]);
  const store = createQuotaWaitsStore({ rpc: fake.rpc as never });
  const { host, visible } = fakePillHost();
  const controller = createQuotaPills(host as never, store, (() => null) as never, { now: () => now });
  await store.refresh();
  await flush();
  assert.equal(visible().a1, '额度 · 已恢复，未开自动继续');
  await store.setAutoResume('a1', true);
  assert.equal(visible().a1, '额度 · 正在继续');
  controller.dispose();
  store.dispose();
});

test('标签移除时删除工作区和重试时间两个表中的条目', async () => {
  const fake = fakeRpc([wait(), wait({ agentId: 'a2' })]);
  const store = createQuotaWaitsStore({ rpc: fake.rpc as never });
  const { host, visible } = fakePillHost({ a1: 'ws-1', a2: null });
  const controller = createQuotaPills(host as never, store, (() => null) as never, { now: () => now });
  await store.refresh();
  await flush();
  assert.deepEqual(Object.keys(visible()), ['a1']);
  assert.deepEqual(controller.tracked(), { pills: 1, workspaces: 1, retryAt: 1 });
  fake.state.waits = [];
  await store.refresh();
  assert.deepEqual(visible(), {});
  assert.deepEqual(controller.tracked(), { pills: 0, workspaces: 0, retryAt: 0 });
  controller.dispose();
  store.dispose();
});
