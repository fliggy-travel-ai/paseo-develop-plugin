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
