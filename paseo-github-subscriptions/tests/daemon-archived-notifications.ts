import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Harness, mcpSession, pluginRoot, sleep, startGithubFixture, waitFor } from './daemon-lib.ts';

// 用公开 MCP 重现普通完成订阅流程，并在真实宿主上核对归档队列接口。
const github = await startGithubFixture();
const harness = await Harness.create({ fixtureUrl: github.url });
let connection: Awaited<ReturnType<Harness['connect']>> | undefined;
try {
  await harness.startDaemon();
  await harness.cli(['plugin', 'install', join(pluginRoot, 'tests/fixtures/provider')]);
  const { client, paseo, mcp } = connection = await harness.connect();
  const queueSupported = client.getLastServerInfoMessage()?.features?.agentMessageQueue === true;
  const workspace = await paseo.workspaces.create({
    source: { kind: 'directory', path: join(harness.base, 'work') }, title: '归档会话通知验证',
  });
  const create = (title: string) => workspace.agents.create({ config: { provider: 'notification-fixture/deterministic' }, title });
  const active = await create('有效的完成订阅收件人');
  const caller = await create('随后归档的完成订阅收件人');
  const first = await create('对照完成通知的来源');
  const second = await create('归档后完成通知的来源');
  const send = async (from: string, to: string, delay: number) => {
    const result = await mcpSession(mcp, from).call('tools/call', {
      name: 'send_agent_prompt', arguments: { agentId: to, prompt: `finish-loop:${delay}`, notifyOnFinish: true },
    }) as { isError?: boolean; structuredContent?: { success?: boolean } };
    assert.equal(result.isError ?? false, false);
    assert.equal(result.structuredContent?.success, true);
  };
  const timeline = async (id: string) => (await client.fetchAgentTimeline(id, { direction: 'tail', limit: 20 })).entries;
  const reports = async (id: string) => (await timeline(id)).filter(({ item }) =>
    item.type === 'tool_call' && item.name === 'agent_finished');
  await send(active.id, first.id, 200);
  await waitFor(async () => (await reports(active.id)).length === 1, '未归档收件人收到一次完成通知');

  await send(caller.id, second.id, 3500);
  await caller.archive();
  assert.ok((await caller.refresh())?.agent.archivedAt);
  if (queueSupported) {
    const queue = paseo.agents.ref(caller.id).queue;
    await assert.rejects(queue.list({ timeout: 3000 }), /Agent is archived/);
    await assert.rejects(queue.withdraw('fixture-message', { timeout: 3000 }), /Agent is archived/);
  }
  await waitFor(async () => (await timeline(second.id)).some(({ item }) => item.type === 'assistant_message'), '归档后的来源回合已结束');
  await sleep(2000);
  const count = (await reports(caller.id)).length;
  console.log(JSON.stringify({ queueSupported, archivedQueueRejected: queueSupported, activeReports: 1, archivedReports: count }));
} finally {
  await connection?.client.close();
  try { assert.deepEqual(await harness.cleanup(), { stopped: true, removed: true }); }
  finally { await github.close(); }
}
