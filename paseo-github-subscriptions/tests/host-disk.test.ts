import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HostDiskSectionSchema } from '../server/modules/ops-host-disk/config.ts';
import { HostDiskMonitor, chiefOf, lowResources, type AgentSummary, type HostDiskDeps } from '../server/modules/ops-host-disk/runtime.ts';

const GIB = 1024 ** 3;
const config = (extra: Record<string, unknown> = {}) => HostDiskSectionSchema.parse({ minFreeDiskGiB: 20, repeatMinutes: 60, ...extra });

function deps(freeGiB: number, agents: AgentSummary[], clock: { now: number }) {
  const sent: Array<[string, string]> = [];
  const created: Array<{ title: string; labels: Record<string, string> }> = [];
  const value: HostDiskDeps = {
    read: async () => ({ disks: [{ path: '/', freeBytes: freeGiB * GIB }], freeMemoryBytes: 8 * GIB }),
    agents: async () => agents,
    send: async (id, text) => { sent.push([id, text]); },
    create: async options => { created.push(options); return 'cleanup-1'; },
    log: () => {},
    now: () => clock.now,
  };
  return { value, sent, created };
}

test('只在低于设定值时列出磁盘与内存问题', () => {
  assert.deepEqual(lowResources({ disks: [{ path: '/', freeBytes: 30 * GIB }], freeMemoryBytes: GIB }, config()), []);
  assert.equal(lowResources({ disks: [{ path: '/', freeBytes: 5 * GIB }], freeMemoryBytes: GIB }, config()).length, 1);
  assert.equal(lowResources({ disks: [{ path: '/', freeBytes: 30 * GIB }], freeMemoryBytes: GIB }, config({ minFreeMemoryGiB: 2 })).length, 1);
});

test('按标签或标题前缀找运行中的总协调会话，跳过已结束的', () => {
  const prefix = '【DSH issue 整理与派发】';
  assert.equal(chiefOf([{ id: 'a', title: `${prefix}巡检`, status: 'closed' }, { id: 'b', title: '【需求】主会话', status: 'running' }], prefix), undefined);
  assert.equal(chiefOf([{ id: 'c', title: `${prefix}巡检`, status: 'idle' }], prefix)?.id, 'c');
  assert.equal(chiefOf([{ id: 'd', title: '其他', status: 'running', labels: { role: 'chief-of-staff' } }], prefix)?.id, 'd');
});

test('有总协调会话时只提醒它，不提醒主会话，并按间隔重复', async () => {
  const clock = { now: 0 };
  const agents = [{ id: 'main', title: '【需求】主会话', status: 'running', labels: { role: 'main' } }, { id: 'chief', title: '【DSH issue 整理与派发】', status: 'idle' }];
  const d = deps(5, agents, clock);
  const monitor = new HostDiskMonitor(config(), 'MacBook', d.value);
  assert.equal((await monitor.check()).state, 'sent-chief');
  assert.deepEqual(d.sent.map(([id]) => id), ['chief']);
  assert.match(d.sent[0]![1], /MacBook.*剩余 5\.0 GiB/u);
  clock.now = 30 * 60_000;
  assert.equal((await monitor.check()).state, 'repeat-wait');
  clock.now = 61 * 60_000;
  assert.equal((await monitor.check()).state, 'sent-chief');
  assert.equal(d.created.length, 0);
});

test('没有总协调会话时建一个清理会话，已有清理会话时不重复建', async () => {
  const clock = { now: 0 };
  const cleanup = { provider: 'glm-acp-agent', model: 'glm-5.3-flash', cwd: '/tmp' };
  const d = deps(5, [{ id: 'main', title: '【需求】主会话', status: 'running' }], clock);
  const monitor = new HostDiskMonitor(config({ cleanup }), 'MacBook', d.value);
  assert.deepEqual(await monitor.check(), { state: 'created-cleanup', agentId: 'cleanup-1', problems: ['/ 剩余 5.0 GiB（低于 20 GiB）'] });
  assert.deepEqual(d.created[0]!.labels, { role: 'disk-cleanup' });
  assert.equal(d.sent.length, 0);
  const running = deps(5, [{ id: 'cleanup-1', status: 'running', labels: { role: 'disk-cleanup' } }], clock);
  assert.equal((await new HostDiskMonitor(config({ cleanup }), 'MacBook', running.value).check()).state, 'cleanup-running');
  assert.equal(running.created.length, 0);
});

test('没有配置清理会话时只记录；恢复后重新计时', async () => {
  const clock = { now: 0 };
  const d = deps(5, [], clock);
  const monitor = new HostDiskMonitor(config(), 'MacBook', d.value);
  assert.equal((await monitor.check()).state, 'no-handler');
  assert.equal(d.created.length + d.sent.length, 0);
  const healthy = deps(50, [], clock);
  assert.equal((await new HostDiskMonitor(config(), 'MacBook', healthy.value).check()).state, 'ok');
});
