import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import {
  formatScheduleWorkspaceTitle,
  scheduleCadencePrefix,
  scheduledWorkspace,
  syncScheduleWorkspace,
  type ScheduleAgent,
  type ScheduleCadence,
  type ScheduleWorkspacePort,
} from '../server/modules/schedule-workspaces/sync.ts';

function fixture(cadence: ScheduleCadence | null = { type: 'cron', expression: '0 9 * * *', timezone: 'Asia/Shanghai' }) {
  const agent: ScheduleAgent = { workspaceId: 'workspace', labels: { 'paseo.schedule-id': 'schedule' } };
  const schedule = { name: '上游同步分析', cadence, target: { type: 'new-agent' } };
  const workspace = { name: '自动生成标题', pinnedAt: null as string | null, archivedAt: null as string | null };
  const calls: string[] = [];
  const port: ScheduleWorkspacePort = {
    schedule: async () => schedule,
    workspace: async () => workspace,
    rename: async (_id, title) => { calls.push(title); workspace.name = title; },
    pin: async () => { calls.push('pin'); workspace.pinnedAt = 'now'; },
  };
  return { agent, schedule, workspace, calls, port };
}

test('定时任务按每日 cron 命名并置顶，重复执行不重复写入', async () => {
  const sample = fixture();
  assert.equal(await syncScheduleWorkspace(sample.port, sample.agent), true);
  assert.deepEqual(sample.calls, ['【每日】上游同步分析', 'pin']);
  assert.equal(await syncScheduleWorkspace(sample.port, sample.agent), true);
  assert.equal(sample.calls.length, 2);
});

test('按 cron 表达式自动识别每日、每周、每月并去掉已有或冲突旧前缀', async () => {
  const weekly = fixture({ type: 'cron', expression: '0 9 * * 1', timezone: 'Asia/Shanghai' });
  weekly.schedule.name = '【每周】产品交互文案易用性分析';
  await syncScheduleWorkspace(weekly.port, weekly.agent);
  assert.equal(weekly.workspace.name, '【每周】产品交互文案易用性分析');

  const stacked = fixture({ type: 'cron', expression: '0 9 * * 1' });
  stacked.schedule.name = '【每日】【每周】产品交互文案易用性分析';
  await syncScheduleWorkspace(stacked.port, stacked.agent);
  assert.equal(stacked.workspace.name, '【每周】产品交互文案易用性分析');

  const switchedToMonthly = fixture({ type: 'cron', expression: '0 10 1 * *' });
  switchedToMonthly.schedule.name = '【每日】月度复盘汇总';
  await syncScheduleWorkspace(switchedToMonthly.port, switchedToMonthly.agent);
  assert.equal(switchedToMonthly.workspace.name, '【每月】月度复盘汇总');

  for (const name of ['【每日】上游同步分析', ' 【每日】 【每日】上游同步分析 ', '【每周】上游同步分析']) {
    const sample = fixture({ type: 'cron', expression: '30 8,20 * * *' });
    sample.schedule.name = name;
    await syncScheduleWorkspace(sample.port, sample.agent);
    assert.equal(sample.workspace.name, '【每日】上游同步分析');
  }

  assert.equal(scheduleCadencePrefix({ type: 'cron', expression: '@daily' }), '【每日】');
  assert.equal(scheduleCadencePrefix({ type: 'cron', expression: '@midnight' }), '【每日】');
  assert.equal(scheduleCadencePrefix({ type: 'cron', expression: '@weekly' }), '【每周】');
  assert.equal(scheduleCadencePrefix({ type: 'cron', expression: '0 9 * * mon' }), '【每周】');
  assert.equal(scheduleCadencePrefix({ type: 'cron', expression: '@monthly' }), '【每月】');
});

test('识别不了的周期保持原名，不乱加前缀', async () => {
  const unrecognized: Array<ScheduleCadence | null> = [
    { type: 'cron', expression: '*/15 * * * *' },
    { type: 'cron', expression: '0 * * * *' },
    { type: 'cron', expression: '0 */2 * * *' },
    { type: 'cron', expression: '0 9 */2 * *' },
    { type: 'cron', expression: '0 9 * * 1-5' },
    { type: 'cron', expression: '0 9 1 1 *' },
    { type: 'cron', expression: '0 9 1 * 1' },
    { type: 'cron', expression: 'bad cron' },
    { type: 'every', everyMs: 3_600_000 },
    null,
  ];
  for (const cadence of unrecognized) {
    assert.equal(scheduleCadencePrefix(cadence), null);
    assert.equal(formatScheduleWorkspaceTitle('自定义巡检任务', cadence), '自定义巡检任务');
    const sample = fixture(cadence);
    sample.schedule.name = '自定义巡检任务';
    await syncScheduleWorkspace(sample.port, sample.agent);
    assert.equal(sample.workspace.name, '自定义巡检任务');
  }
});

test('工作区显式标题优先于默认名称，已置顶时无需写入', async () => {
  const sample = fixture();
  sample.port.workspace = async () => ({ name: '默认目录名', title: '【每日】上游同步分析', pinnedAt: 'now' });
  assert.equal(await syncScheduleWorkspace(sample.port, sample.agent), true);
  assert.deepEqual(sample.calls, []);
});

test('普通会话、子会话、已归档会话和无工作区会话不处理', () => {
  const agents: ScheduleAgent[] = [
    { workspaceId: 'workspace' },
    { labels: { 'paseo.schedule-id': 'schedule' } },
    { ...fixture().agent, archivedAt: 'now' },
    { workspaceId: 'workspace', labels: { 'paseo.schedule-id': 'schedule', 'paseo.parent-agent-id': 'parent' } },
  ];
  for (const agent of agents) assert.equal(scheduledWorkspace(agent), null);
});

test('删除的任务、心跳、空任务名和已归档工作区不写入', async () => {
  for (const kind of ['deleted', 'heartbeat', 'empty', 'archived', 'missing']) {
    const sample = fixture();
    if (kind === 'deleted') sample.port.schedule = async () => null;
    if (kind === 'heartbeat') sample.schedule.target.type = 'agent';
    if (kind === 'empty') sample.schedule.name = '【每日】';
    if (kind === 'archived') sample.workspace.archivedAt = 'now';
    if (kind === 'missing') sample.port.workspace = async () => null;
    assert.equal(await syncScheduleWorkspace(sample.port, sample.agent), false);
    assert.deepEqual(sample.calls, []);
  }
});

test('置顶失败后允许重试，保留已完成的改名', async () => {
  const sample = fixture(); const pin = sample.port.pin;
  sample.port.pin = async () => { throw Error('连接断开'); };
  await assert.rejects(syncScheduleWorkspace(sample.port, sample.agent), /连接断开/);
  sample.port.pin = pin;
  await syncScheduleWorkspace(sample.port, sample.agent);
  assert.deepEqual(sample.calls, ['【每日】上游同步分析', 'pin']);
});

test('模块启动分页补齐，创建钩子处理新增会话并在停止后解除', async () => {
  const { scheduleWorkspacesModule } = await import('../server/modules/schedule-workspaces/index.ts');
  const sample = fixture();
  const calls: string[] = [];
  const first = { ...sample.agent, id: 'first' };
  const later = { ...sample.agent, id: 'later', workspaceId: 'later-workspace' };
  let hook: (event: { agent: { id: string; workspaceId: string; parentAgentId: string | null } }) => Promise<void>;
  let removed = false;
  const client = {
    fetchAgents: async ({ page }: { page: { cursor?: string } }) => page.cursor
      ? { entries: [{ agent: first }], pageInfo: { hasMore: false } }
      : { entries: [{ agent: { id: 'ordinary' } }], pageInfo: { hasMore: true, nextCursor: 'second' } },
    fetchAgent: async (id: string) => ({ agent: id === 'first' ? first : later }),
    scheduleInspect: async () => ({ schedule: sample.schedule }),
    fetchWorkspaces: async () => ({ entries: [{ ...sample.workspace, id: 'workspace' }, { ...sample.workspace, id: 'later-workspace' }], pageInfo: { hasMore: false } }),
    setWorkspaceTitle: async (id: string, title: string) => { calls.push(`${id}:${title}`); },
    setWorkspacePinned: async (id: string) => { calls.push(`${id}:pin`); },
  };
  const cleanup = scheduleWorkspacesModule.register({
    services: { daemon: { ready: async () => ({ client }) } },
    server: { addHook: (name: string, handler: typeof hook) => {
      assert.equal(name, 'agent.create.after'); hook = handler;
      return () => { removed = true; };
    } },
  } as never);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['workspace:【每日】上游同步分析', 'workspace:pin']);
  const event = { agent: { id: 'later', workspaceId: 'later-workspace', parentAgentId: null } };
  await hook!(event);
  await hook!(event);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(calls.slice(2), ['later-workspace:【每日】上游同步分析', 'later-workspace:pin']);
  if (cleanup) await cleanup();
  assert.equal(removed, true);
});
