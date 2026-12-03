import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { snapshot } from '../server/modules/capacity/index.ts';
import { CAPACITY_DEFAULT } from '../server/modules/capacity/config.ts';
test('假守护进程：仅统计置顶工作区里未关闭会话', async () => {
  const report = { id: 'claude-accounts:account', sourceId: 'claude-accounts', fetchedAt: new Date().toISOString(), report: { status: 'available', planLabel: 'Pro ai', windows: [{ id: 'five_hour', remainingPct: 100, resetsAt: null }, { id: 'weekly', remainingPct: 100 }] } };
  const client = {
    listUsageReports: async () => ({ reports: [report] }),
    fetchWorkspaces: async () => ({ entries: [{ id: 'pinned', pinnedAt: 'now' }, { id: 'normal', pinnedAt: null }], pageInfo: { hasMore: false } }),
    fetchAgents: async () => ({ entries: [
      { agent: { id: 'a', workspaceId: 'pinned', provider: 'claude-1', status: 'idle' } },
      { agent: { id: 'b', workspaceId: 'pinned', provider: 'claude-1', status: 'closed' } },
      { agent: { id: 'c', workspaceId: 'normal', provider: 'claude-1', status: 'running' } },
    ], pageInfo: { hasMore: false } }),
  };
  const result = await snapshot(client as never, '/tmp', CAPACITY_DEFAULT, 'claude-accounts', { mapping: new Map([['claude-1', 'account']]), providers: ['claude-1'] });
  assert.equal(result.accounts[0]?.load.total, 1); assert.equal(result.totalCanAdd, 1); assert.equal(result.recommendedProvider, 'claude-1');
});

test('影子与切回旧算法保留原值，阶段模式将同一账号跨机与本机别名合并一次', async () => {
  const now = Date.parse('2026-12-03T06:00:00Z');
  const report = { id: 'claude-accounts:account', sourceId: 'claude-accounts', fetchedAt: new Date(now).toISOString(),
    report: { status: 'available', planLabel: 'Max 5x', windows: [{ id: 'five_hour', remainingPct: 100 }, { id: 'weekly', remainingPct: 100 }] } };
  const client = { listUsageReports: async () => ({ reports: [report] }), getProvidersSnapshot: async () => ({ entries: [{ provider: 'fixture-codex' }] }) };
  const main = { hostId: 'local', provider: 'main-provider', id: 'a', role: 'main', stage: 'light', status: 'idle' } as const;
  const child = { hostId: 'remote', provider: 'child-provider', id: 'a', role: 'child', stage: 'light', status: 'idle' } as const;
  const options = {
    now: () => now,
    load: { unknownStages: false, accounts: [
      { provider: 'main-provider', key: 'shared', verified: true, reportKey: 'account', sessions: [main], legacy: [main] },
      { provider: 'alias-provider', key: 'shared', verified: true, reportKey: 'account', sessions: [], legacy: [] },
    ] },
    hosts: {
      selfId: () => 'local',
      hosts: async () => [{ id: 'local', online: true }, { id: 'remote', online: true }],
      invokePlugin: async () => ({ accounts: [{ key: 'shared', sessions: [child, child] }], unresolved: false }),
    } as never,
  };
  const fallback = await snapshot(client as never, '/tmp', { ...CAPACITY_DEFAULT, algorithm: 'legacy' }, 'claude-accounts', options);
  const shadow = await snapshot(client as never, '/tmp', CAPACITY_DEFAULT, 'claude-accounts', options);
  const stage = await snapshot(client as never, '/tmp', { ...CAPACITY_DEFAULT, algorithm: 'stage' }, 'claude-accounts', options);
  assert.equal(fallback.totalCanAdd, 7);
  assert.equal(shadow.totalCanAdd, fallback.totalCanAdd);
  assert.equal(shadow.recommendedProvider, fallback.recommendedProvider);
  assert.equal(stage.totalCanAdd, 1);
  assert.deepEqual(stage.accounts.map(account => account.load.total), [2, 2]);
  for (const account of stage.accounts) {
    const sessions = 'sessions' in account ? account.sessions : [];
    const remote = sessions.find(session => session.hostId === 'remote');
    assert.equal(remote?.stage, 'idle');
    assert.equal(remote?.predictedFiveHourPctPerHour, 0);
  }
  assert.equal(stage.comparison?.rows.find(row => row.provider === 'fixture-codex')?.reason, '未纳入 Claude 容量模型');
  assert.equal(stage.comparison?.complete, true);
  assert.equal(fallback.comparison, undefined);
});

test('已知共享账号的远端读失败时只暂停该账号的推荐', async () => {
  const now = Date.parse('2026-12-03T06:00:00Z');
  const date = new Date(now).toISOString();
  const reports = ['shared', 'local-only'].map(key => ({
    id: `claude-accounts:${key}`, sourceId: 'claude-accounts', fetchedAt: date,
    report: { status: 'available', planLabel: 'Max 5x', windows: [{ id: 'five_hour', remainingPct: 100 }, { id: 'weekly', remainingPct: 100 }] },
  }));
  const result = await snapshot({ listUsageReports: async () => ({ reports }), getProvidersSnapshot: async () => ({ entries: [] }) } as never,
    '/tmp', { ...CAPACITY_DEFAULT, algorithm: 'stage' }, 'claude-accounts', {
      now: () => now,
      load: { unknownStages: false, accounts: ['shared', 'local-only'].map(key => ({ provider: key, key, verified: true, reportKey: key, sessions: [], legacy: [] })) },
      hosts: { selfId: () => 'local', hosts: async () => [{ id: 'remote', online: false }] } as never,
      samples: { ready: async () => {}, previousShares: () => ({ remote: ['shared'] }), history: () => ({}) } as never,
    });
  assert.equal(result.recommendedProvider, 'local-only');
  assert.equal(result.comparison?.complete, false);
  assert.equal(result.comparison?.rows.find(row => row.provider === 'shared')?.reason, '同账号远端会话负载暂不可读');
});
