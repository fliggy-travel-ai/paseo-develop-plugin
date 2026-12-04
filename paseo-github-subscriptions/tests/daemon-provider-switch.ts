import assert from 'node:assert/strict';
import { cp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Harness, pluginRoot, waitFor } from './daemon-lib.ts';
import { daemonMigrationPort } from '../server/modules/capacity/daemon-migration.ts';
import { MigrationJournal } from '../server/modules/capacity/journal.ts';
import { migrate } from '../server/modules/capacity/migrate.ts';
import { calculate } from '../server/modules/capacity/model.ts';
import { reconcileSwitch } from '../server/modules/capacity/provider-switch.ts';

const source = 'notification-fixture';
const target = 'notification-fixture-target';
const harness = await Harness.create({ fixtureUrl: 'http://127.0.0.1' });
let connection: Awaited<ReturnType<Harness['connect']>> | undefined;
try {
  await harness.startDaemon();
  const fixture = join(pluginRoot, 'tests/fixtures/provider');
  const targetFixture = join(harness.base, 'target-fixture');
  await cp(fixture, targetFixture, { recursive: true });
  for (const file of ['paseo-plugin.json', 'server/provider.ts']) {
    const path = join(targetFixture, file);
    await writeFile(path, (await readFile(path, 'utf8')).replaceAll(source, target));
  }
  await harness.cli(['plugin', 'install', fixture]);
  await harness.cli(['plugin', 'install', targetFixture]);
  const { client, paseo } = connection = await harness.connect();
  assert.equal(client.getLastServerInfoMessage()?.features?.providerSwitching, true);
  const workspace = await paseo.workspaces.create({ title: '换号隔离演练', source: { kind: 'directory', path: join(harness.base, 'work') } });
  const journal = new MigrationJournal(join(harness.home, 'capacity', 'switches.json'));
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  const port = daemonMigrationPort(client, undefined, async () => {}, async (event, data) => { events.push({ event, data }); }, new AbortController().signal, journal);
  port.autoResume = async () => true;
  port.setAutoResume = async () => {};
  const now = Date.now();
  const account = (provider: string, five: number) => calculate({
    provider, now, agents: [],
    report: { fetchedAt: new Date(now).toISOString(), report: {
      status: 'available', planLabel: 'Max 5x',
      windows: [
        { id: 'five_hour', remainingPct: five, resetsAt: new Date(now + 3600_000).toISOString() },
        { id: 'weekly', remainingPct: 80 },
      ],
    } },
  });
  const start = async () => {
    const agent = await workspace.agents.create({ config: { provider: source + '/deterministic' }, labels: { role: 'test', need: 'fixture' } });
    await client.sendAgentMessage(agent.id, 'ask');
    const pending = await waitFor(async () => (await port.read(agent.id))?.pendingPermissions?.[0], '出现独立测试提问');
    assert.equal(pending.kind, 'question');
    const original = (await port.read(agent.id))!;
    const accounts = [account(source, 0), account(target, 100)];
    assert.equal(await migrate(port, { ...original, labels: { ...original.labels, role: 'main' } }, accounts, 'live', now), 'switch_pending');
    const record = journal.get(agent.id)!;
    assert.equal(await port.switching!.inspect(agent.id, record.switch!), 'queued');
    assert.equal(events.at(-1)?.event, 'main_switch_queued');
    assert.equal(events.at(-1)?.data.waitingForAnswer, true);
    assert.equal((await port.read(agent.id))?.provider, source);
    return { agent, accounts, record };
  };
  const completed = await start();
  const { agent, accounts, record } = completed;
  const original = (await client.fetchAgent(agent.id))!.agent;
  await client.respondToPermissionAndWait(agent.id, original.pendingPermissions[0]!.id, { behavior: 'allow' }, 10_000);
  await waitFor(async () => await port.switching!.inspect(agent.id, record.switch!) === 'committed', '读回同一请求的切换标记、目标 Provider 和首条提示');
  assert.equal((await reconcileSwitch(port, journal, agent.id, record, accounts, 'live')).kind, 'completed');
  assert.equal(events.at(-1)?.event, 'main_provider_switched');
  assert.equal(events.at(-1)?.data.method, 'provider_switch');
  assert.equal(events.at(-1)?.data.newAgentId, agent.id);
  assert.equal((await port.read(agent.id))?.labels.role, 'test');
  assert.equal((await port.read(agent.id))?.workspaceId, workspace.id);

  const cancelled = await start();
  cancelled.accounts[0]!.fiveHour!.remainingPct = 1;
  assert.equal((await reconcileSwitch(port, journal, cancelled.agent.id, cancelled.record, cancelled.accounts, 'live')).kind, 'cancelled');
  assert.equal(events.at(-1)?.event, 'main_switch_cancelled');
  assert.equal(await port.switching!.inspect(cancelled.agent.id, cancelled.record.switch!), 'missing');
  assert.equal((await port.read(cancelled.agent.id))?.provider, source);
  assert.equal((await port.read(cancelled.agent.id))?.pendingPermissions?.[0]?.kind, 'question');
  console.log('待答排队、答复后原地切换、额度恢复撤回均通过，通知和编号读回一致');
} finally {
  await connection?.client.close();
  assert.deepEqual(await harness.cleanup(), { stopped: true, removed: true });
}
