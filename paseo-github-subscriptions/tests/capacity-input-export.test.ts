import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CAPACITY_DEFAULT } from '../server/modules/capacity/config.ts';
import { snapshot } from '../server/modules/capacity/snapshot.ts';
import type { CapacityReplay } from '../shared/capacity-replay.ts';

test('导出使用同一轮采集的输入和席位，去掉身份，候选代码离线重算', async t => {
  const now = Date.parse('2026-12-03T06:00:00Z');
  const date = (hours: number) => new Date(now + hours * 3600_000).toISOString();
  const report = { id: 'claude-accounts:identity-fixture', sourceId: 'claude-accounts', fetchedAt: date(0), report: {
    status: 'available', planLabel: 'Max 5x identity-fixture',
    windows: [
      { id: 'five_hour', usedPct: 0, resetsAt: date(4) },
      { id: 'weekly', remainingPct: 90, resetsAt: date(148) },
      { id: 'identity-fixture', remainingPct: 88 },
    ],
  } };
  const local = { provider: 'provider-fixture', key: 'identity-fixture', verified: true, reportKey: 'identity-fixture' };
  const child = { id: 'agent-fixture', hostId: 'remote-fixture', provider: 'remote-provider-fixture', role: 'child', stage: 'light', status: 'idle' } as const;
  const main = { id: 'main-fixture', hostId: 'local-fixture', provider: local.provider, role: 'main', stage: 'light', status: 'idle' } as const;
  const client = { listUsageReports: async () => ({ reports: [report] }), getProvidersSnapshot: async () => ({ entries: [] }) };
  const values: CapacityReplay[] = [];
  const options = {
    now: () => now, capture: (value: CapacityReplay) => { values.push(value); },
    load: { unknownStages: false, accounts: [
      { ...local, sessions: [main], legacy: [main] },
      { ...local, provider: 'alias-fixture', sessions: [], legacy: [] },
    ] },
    hosts: {
      selfId: () => 'local-fixture',
      hosts: async () => [{ id: 'local-fixture', online: true }, { id: 'remote-fixture', online: true }],
      invokePlugin: async () => ({ accounts: [{ key: local.key, sessions: [child] }], unresolved: false }),
    } as never,
  };
  const live = await snapshot(client as never, tmpdir(), { ...CAPACITY_DEFAULT, algorithm: 'stage' }, 'claude-accounts', options);
  const input = values[0]!;
  assert.doesNotMatch(JSON.stringify(input), /fixture/);
  assert.deepEqual(input.comparison, { complete: true, unobservedHosts: 0 });
  assert.equal(input.rows[0]?.account, input.rows[1]?.account);
  assert.deepEqual(input.rows[0]?.stage?.sessions.map(({ role, stage }) => ({ role, stage })), [
    { role: 'child', stage: 'light' }, { role: 'main', stage: 'light' },
  ]);
  assert.equal(input.rows[0]?.baseline.legacy, 3);
  assert.equal(input.rows[0]?.baseline.stage?.heavy, live.totalCanAdd);

  const temp = mkdtempSync(join(tmpdir(), 'capacity-replay-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const file = join(temp, 'input.json');
  writeFileSync(file, JSON.stringify(input));
  const compare = () => JSON.parse(execFileSync(process.execPath, ['--experimental-strip-types', 'scripts/capacity-compare.ts', 'compare', file], { encoding: 'utf8' }));
  const result = compare();
  assert.equal(result.accounts.length, 1);
  assert.deepEqual(result.total.candidate, result.total.deployed);
  assert.equal(result.total.candidate.stage.heavy, live.totalCanAdd);

  input.rows[0]!.baseline.legacy = 0;
  writeFileSync(file, JSON.stringify(input));
  assert.equal(compare().total.candidate.legacy, 7);
  assert.equal(compare().total.deployed.legacy, 4);

  await snapshot(client as never, tmpdir(), { ...CAPACITY_DEFAULT, algorithm: 'legacy' }, 'claude-accounts', options);
  assert.equal(values[1]?.comparison, null);
  assert.equal(values[1]?.rows[0]?.stage, null);
});
