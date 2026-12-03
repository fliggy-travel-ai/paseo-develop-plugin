import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Harness, PLUGIN_ID, mcpSession, pluginRoot, sleep, startGithubFixture, waitFor } from './daemon-lib.ts';

/** 调用真实内置 MCP。在独立守护进程中对比完成订阅与无订阅转达。 */
const mode = process.argv[2];
assert.ok(mode === 'baseline' || mode === 'candidate', '用 baseline 或 candidate 选择固定对照组');
const requireWithdrawal = process.argv.includes('--require-withdrawal');
const github = await startGithubFixture();
const harness = await Harness.create({ fixtureUrl: github.url });
let connection: Awaited<ReturnType<Harness['connect']>> | undefined;
try {
  if (mode === 'candidate') {
    await harness.stagePlugin();
    await harness.writeToken();
  }
  await harness.startDaemon();
  await harness.cli(['plugin', 'install', join(pluginRoot, 'tests/fixtures/provider')]);
  if (mode === 'candidate') {
    await harness.cli(['plugin', 'install', harness.stage], 120_000);
  }
  const { client, paseo, mcp } = connection = await harness.connect();
  const serverInfo = client.getLastServerInfoMessage();
  const workspace = await paseo.workspaces.create({ source: { kind: 'directory', path: join(harness.base, 'work') }, title: '完成通知隔离验证' });
  const provider = 'notification-fixture/deterministic';
  const chief = await workspace.agents.create({ config: { provider }, title: '验证幕僚长', labels: { role: 'coordinator' } });
  await client.setWorkspaceLabel({ workspaceId: workspace.id, label: { name: '幕僚长', color: 'emerald' }, assigned: true });
  const create = (title: string, parent?: string) => workspace.agents.create({ title, parent, config: { provider } });
  const timeline = async (id: string) => (await client.fetchAgentTimeline(id, { direction: 'tail', limit: 80 })).entries;
  const reports = async (id: string) => (await timeline(id)).filter(row => row.item.type === 'tool_call' && row.item.name === 'agent_finished').length;
  const countAlerts = async () => (await timeline(chief.id)).filter(row => row.item.type === 'user_message' &&
    row.item.text.startsWith('【升级通知】完成通知空转')).length;
  const send = async (from: string, to: string, delay: number, notifyOnFinish: boolean, count: number) => {
    const session = mcpSession(mcp, from);
    for (let index = 0; index < count; index++) {
      const result = await session.call('tools/call', {
        name: 'send_agent_prompt', arguments: { agentId: to, prompt: `finish-loop:${delay}`, notifyOnFinish },
      }) as { isError?: boolean; structuredContent?: { success?: boolean } };
      assert.equal(result.isError ?? false, false);
      assert.equal(result.structuredContent?.success, true);
    }
  };
  const left = await create('父会话');
  const right = await create('子会话', left.id);
  const sendPair = (notifyOnFinish: boolean, count: number, a: string, b: string) =>
    Promise.all([send(a, b, 400, notifyOnFinish, count), send(b, a, 310, notifyOnFinish, count)]);
  await sendPair(true, 3, left.id, right.id);
  let counts: number[] = [];
  let exhausted = false;
  const until = Date.now() + 20_000;
  let lastChange = Date.now();
  while (Date.now() < until) {
    const next = await Promise.all([reports(left.id), reports(right.id)]);
    if (next.some((count, index) => count !== counts[index])) lastChange = Date.now();
    counts = next;
    if (counts.reduce((sum, count) => sum + count, 0) >= 12) { exhausted = true; break; }
    if (counts.every(count => count > 0) && Date.now() - lastChange > 5000) break;
    await sleep(150);
  }
  assert.ok(counts.every(count => count > 0), '双向订阅必须都有真实完成回执');
  const recorded = await harness.readText('github-subscriptions/finish-loop/incidents.json')
    .then(content => JSON.parse(content).incidents.map((event: { trips: number; delivery: string; withdrawal?: string }) =>
      ({ trips: event.trips, delivery: event.delivery, withdrawal: event.withdrawal })))
    .catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return []; throw error; });
  const alerts = await countAlerts();
  assert.ok(alerts <= 1);
  const moduleState = mode === 'candidate'
    ? (await client.invokePluginRpc(PLUGIN_ID, 'modules.status', {}) as { modules: Array<{ id: string; state: string }> }).modules.find(module => module.id === 'ops.finishLoop')?.state
    : undefined;
  if (mode === 'candidate') assert.equal(moduleState, 'running');
  console.log(JSON.stringify({ mode, queueCapability: serverInfo?.features?.agentMessageQueue === true, counts, exhausted, recorded, alerts, moduleState }));
  const withdrawn = recorded.some((event: { withdrawal?: string }) => event.withdrawal === 'withdrawn');
  if (requireWithdrawal) assert.ok(withdrawn, '本轮未观察到可撤回窗口');
  if (withdrawn) {
    assert.equal(alerts, 1);
    const ids = [left.id, right.id];
    const idle = async () => (await Promise.all(ids.map(id => client.fetchAgent(id)))).every(entry => entry?.agent.status === 'idle');
    await waitFor(idle, '撤回后双方空闲', 15_000);
    const settled = await Promise.all(ids.map(reports));
    await sleep(60_000);
    assert.equal(await idle(), true);
    assert.deepEqual(await Promise.all(ids.map(reports)), settled);
    assert.equal(await countAlerts(), 1);
    console.log('撤回后双方空闲，60 秒内无新增完成报告，幕僚长只实收一次');
  }
  await client.archiveAgent(left.id);
  await client.archiveAgent(right.id);
  const controlA = await create('转达会话甲');
  const controlB = await create('转达会话乙');
  await sendPair(false, 1, controlA.id, controlB.id);
  for (const id of [controlA.id, controlB.id]) {
    await waitFor(async () => (await timeline(id)).some(row => row.item.type === 'assistant_message'), '转达会话收到消息', 12_000);
  }
  assert.deepEqual(await Promise.all([reports(controlA.id), reports(controlB.id)]), [0, 0]);
  console.log('双向显式 false 均送达，完成报告为 0');
} finally {
  await connection?.client.close();
  try { assert.deepEqual(await harness.cleanup(), { stopped: true, removed: true }); }
  finally { await github.close(); }
}
