import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Harness, PLUGIN_ID, mcpSession, pluginRoot, sleep, startGithubFixture, waitFor } from './daemon-lib.ts';

const fixtureLabel = 'fixture-archived-at';

// 普通归档路径在发布版上不会唤醒。只在临时插件副本为一条真实宿主时间线注入归档字段，
// 用于构造现场输入并保留真实钩子、通知投递和重载。守护进程与会话状态不变。
async function installArchiveFixture(harness: Harness) {
  await harness.stagePlugin();
  await harness.writeToken();
  const file = join(harness.stage, 'server/daemon.ts');
  const source = await readFile(file, 'utf8');
  const anchor = '        return {\n          paseo: createPaseoApi(active), client: active';
  assert.ok(source.includes(anchor));
  const injected = `        const readTimeline = active.fetchAgentTimeline.bind(active);
        active.fetchAgentTimeline = async (...args) => {
          const page = await readTimeline(...args);
          const archivedAt = page.agent?.labels?.['${fixtureLabel}'];
          return page.agent && archivedAt ? { ...page, agent: { ...page.agent, archivedAt } } : page;
        };
`;
  await writeFile(file, source.replace(anchor, injected + anchor));
  await harness.cli(['plugin', 'install', harness.stage], 120_000);
}

const github = await startGithubFixture();
const harness = await Harness.create({ fixtureUrl: github.url });
let connection: Awaited<ReturnType<Harness['connect']>> | undefined;
try {
  await harness.startDaemon();
  await harness.cli(['plugin', 'install', join(pluginRoot, 'tests/fixtures/provider')]);
  const { client, paseo, mcp } = connection = await harness.connect();
  const queueSupported = client.getLastServerInfoMessage()?.features?.agentMessageQueue === true;
  if (!queueSupported) await installArchiveFixture(harness);
  const workspace = await paseo.workspaces.create({
    source: { kind: 'directory', path: join(harness.base, 'work') }, title: '归档会话通知验证',
  });
  await client.setWorkspaceLabel({ workspaceId: workspace.id, label: { name: '幕僚长', color: 'emerald' }, assigned: true });
  const create = (title: string, labels?: Record<string, string>) => workspace.agents.create({
    config: { provider: 'notification-fixture/deterministic' }, title, labels,
  });
  const active = await create('正常的完成订阅收件人');
  const caller = await create('随后归档的完成订阅收件人');
  const first = await create('对照完成通知的来源');
  const second = await create('归档后完成通知的来源');
  const send = async (from: string, to: string, prompt: string) => {
    const result = await mcpSession(mcp, from).call('tools/call', {
      name: 'send_agent_prompt', arguments: { agentId: to, prompt, notifyOnFinish: true },
    }) as { isError?: boolean; structuredContent?: { success?: boolean } };
    assert.equal(result.isError ?? false, false);
    assert.equal(result.structuredContent?.success, true);
  };
  const timeline = async (id: string) => (await client.fetchAgentTimeline(id, { direction: 'tail', limit: 20 })).entries;
  const reports = async (id: string, kind = 'agent_finished') => (await timeline(id)).filter(({ item }) =>
    item.type === 'tool_call' && item.name === kind);
  await send(active.id, first.id, 'finish-loop:200');
  await waitFor(async () => (await reports(active.id)).length === 1, '未归档收件人收到一次完成通知');

  await send(caller.id, second.id, 'finish-loop:3500');
  await caller.archive();
  assert.ok((await caller.refresh())?.agent.archivedAt);
  await waitFor(async () => (await timeline(second.id)).some(({ item }) => item.type === 'assistant_message'), '归档后的来源回合已结束');
  await sleep(2000);
  console.log(JSON.stringify({ queueSupported, activeReports: 1, archivedReports: (await reports(caller.id)).length }));

  if (queueSupported) {
    const waiting = await create('排队后归档的收件人');
    const sender = await create('排队完成通知来源');
    const permissionSender = await create('排队权限通知来源');
    await waiting.send('hold-short');
    await waitFor(async () => (await timeline(waiting.id)).some(({ item }) =>
      item.type === 'tool_call' && item.name === 'shell' && item.status === 'running'), '收件人正在执行阻塞工具');
    await send(waiting.id, sender.id, 'finish-loop:200');
    await send(waiting.id, permissionSender.id, 'archive-fixture:ask');
    const queue = waiting.queue;
    const ids = await waitFor(async () => {
      const { items } = await queue.list({ timeout: 3000 });
      const notificationId = (agentId: string, event: 'finished' | 'permission-required') => items.find(row =>
        row.state === 'queued' && row.sender.kind === 'agent_notification' && row.sender.event === event &&
        row.sender.agentId === agentId)?.id;
      const finished = notificationId(sender.id, 'finished');
      const permission = notificationId(permissionSender.id, 'permission-required');
      return finished && permission ? [finished, permission] : false;
    }, '原生完成和权限通知进入活动收件人队列');
    await waiting.archive();
    assert.ok((await waiting.refresh())?.agent.archivedAt);
    await assert.rejects(queue.list({ timeout: 3000 }), /Agent is archived/);
    for (const id of ids) await assert.rejects(queue.withdraw(id, { timeout: 3000 }), /Agent is archived/);
    console.log('0.19.0：先读到真实排队的完成及权限通知；归档收件人后，公开列表和两个编号的撤回都返回 Agent is archived');
  } else {
    const archivedAt = new Date().toISOString();
    const fixture = await create('归档唤醒证据夹具', { [fixtureLabel]: archivedAt });
    const chief = await create('现任幕僚长', { role: 'coordinator' });
    const permission = await create('权限通知来源');
    const completed = await create('完成通知来源');
    const alerts = async () => (await timeline(chief.id)).flatMap(({ item }) =>
      item.type === 'user_message' && item.text.startsWith('【升级通知】已归档会话被完成通知唤醒') ? [item.text] : []);
    const key = JSON.stringify([fixture.id, archivedAt]);
    await send(fixture.id, permission.id, 'archive-fixture:ask');
    await waitFor(async () => (await reports(fixture.id, 'agent_needs_permission')).length === 1, '宿主发送原生权限通知');
    const firstAlert = await waitFor(async () => (await alerts())[0], '现任幕僚长实收归档唤醒告警');
    assert.equal(firstAlert.split('\n').length, 1);
    assert.ok(firstAlert.includes(fixture.id.slice(0, 8)));
    const state = async () => JSON.parse(await harness.readText('github-subscriptions/finish-loop/archived-wake-alerts.json')) as Record<string, string>;
    await waitFor(async () => (await state())[key] === 'queued', '首次升级通知回执已落盘');
    await harness.cli(['plugin', 'reload', PLUGIN_ID]);
    await send(fixture.id, completed.id, 'finish-loop:200');
    await waitFor(async () => (await reports(fixture.id)).length === 1, '重载后宿主发送原生完成通知');
    await waitFor(async () => (await fixture.refresh())?.agent.status === 'idle', '第二次通知的收件轮结束');
    await sleep(500);
    assert.deepEqual(await alerts(), [firstAlert]);
    assert.deepEqual(await state(), { [key]: 'queued' });
    assert.equal((await fixture.refresh())?.agent.archivedAt ?? null, null, '宿主会话状态未受夹具修改');
    console.log('0.18.2：向插件注入归档字段；宿主实际生成权限和完成两类通知，重载前后幕僚长共实收一行告警');
  }
} finally {
  await connection?.client.close();
  try { assert.deepEqual(await harness.cleanup(), { stopped: true, removed: true }); }
  finally { await github.close(); }
}
