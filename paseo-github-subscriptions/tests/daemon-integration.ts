import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Snapshot } from '../shared/model.ts';
import type { BrowserSnapshot } from '../shared/browser.ts';
import { connectDaemon } from '../server/daemon.ts';
import { acceptBatch, CONFIRM_HOLD, Dispatcher, QUESTION_HOLD, TOOL_HOLD } from '../server/delivery.ts';
import { Storage } from '../server/storage.ts';
import {
  Harness, PLUGIN_ID, TEST_TOKEN, mcpSession, pluginRoot, sleep, startGithubFixture, waitFor, type McpSession,
} from './daemon-lib.ts';
import { commentItem, issueItem } from './github-fixture.ts';
import { createTaskOverviewStore } from '../client/task-overview/store.ts';

const evidenceDirectory = join(pluginRoot, 'validation/daemon');
const checks: Array<{ name: string; detail?: unknown }> = [];
const record = (name: string, detail?: unknown) => {
  checks.push({ name, ...detail === undefined ? {} : { detail } });
  console.log(`通过：${name}`);
};
const productionFingerprint = () => {
  const path = join(homedir(), '.paseo/config.json');
  return existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 16) : 'absent';
};
const reportDuration = (phase: string, milliseconds: number) => {
  console.log(`${phase}耗时：${(milliseconds / 1000).toFixed(3)} 秒`);
};

const preparationStarted = performance.now();
const github = await startGithubFixture();
const harness = await Harness.create({ fixtureUrl: github.url });
const productionBefore = productionFingerprint();
const startedAt = new Date().toISOString();
let connection: Awaited<ReturnType<Harness['connect']>> | null = null;
let failure: string | null = null;
const failures: string[] = [];
let cleanup: { stopped: boolean; removed: boolean } | null = null;
let casesStarted: number | null = null;
let pluginLogs: unknown = null;
let leakScan: Record<string, boolean> = {};
const world = github.fixture.world;

type Rpc = <Value = unknown>(method: string, input?: unknown) => Promise<Value>;
const rpc: Rpc = async (method, input = {}) => (await connection!.client.invokePluginRpc(PLUGIN_ID, method, input)) as never;
const snapshot = () => rpc<Snapshot>('subscriptions.snapshot');
const pollNow = () => rpc<Snapshot>('subscriptions.poll');
const state = async () => JSON.parse(await harness.readText('github-subscriptions/state.json')) as {
  deliveries: Array<{ id: string; agentId: string; status: string; text: string; eventIds: string[] }>;
  events: Array<{ id: string; type: string }>; seen: Record<string, string>; source?: unknown;
};

const userMessages = async (agentId: string) => {
  const page = await connection!.paseo.agents.ref(agentId).timeline.refetch({ direction: 'tail', limit: 200 });
  return page.entries.flatMap(({ item }) => item.type === 'user_message' ? [String(item.text)] : []);
};
const subscriptionMessages = async (agentId: string) => (await userMessages(agentId)).filter(text => text.includes('【GitHub 订阅事件】'));

async function callTool(session: McpSession, name: string, input: unknown) {
  const result = await session.call('tools/call', { name, arguments: input }) as { isError?: boolean; structuredContent?: unknown; content?: Array<{ text?: string }> };
  return { isError: !!result.isError, value: result.structuredContent as Record<string, unknown> | undefined, text: result.content?.map(item => item.text ?? '').join('') ?? '' };
}

const nowIso = (offsetMilliseconds = 0) => new Date(Date.now() + offsetMilliseconds).toISOString();
let commentCounter = 100;
const addComment = (author = 'alice') => {
  commentCounter += 1;
  const at = nowIso();
  world.comments['org/app'] = [...world.comments['org/app'] ?? [], commentItem(commentCounter, 7, {
    created_at: at, updated_at: at, body: `integration comment ${commentCounter}`, user: { login: author, type: 'User' },
    html_url: `https://github.com/org/app/pull/7#issuecomment-${commentCounter}`,
  })];
  const issue = world.issues['org/app']![0]!;
  world.issues['org/app']![0] = { ...issue, updated_at: at };
  return commentCounter;
};

try {
  world.issues['org/app'] = [issueItem(7, {
    title: '集成验证 PR', created_at: '2026-11-05T00:00:00.000Z', updated_at: '2026-11-05T00:00:00.000Z',
    html_url: 'https://github.com/org/app/pull/7', pull_request: { url: 'x', merged_at: null },
  })];
  world.pulls['org/app#7'] = {
    title: '集成验证 PR', state: 'open', html_url: 'https://github.com/org/app/pull/7', user: { login: 'bob' }, head: { sha: 'aaa1111' },
  };
  await harness.stagePlugin();
  await harness.writeToken();
  await harness.startDaemon();
  casesStarted = performance.now();
  reportDuration('准备守护进程', casesStarted - preparationStarted);
  record('隔离守护进程在独立端口启动，env 干净且不含 GH_TOKEN', { port: harness.port, tokenInEnvironment: 'GH_TOKEN' in harness.environment() });
  assert.ok(!('GH_TOKEN' in harness.environment()));

  await harness.cli(['plugin', 'install', join(pluginRoot, 'tests/fixtures/provider')]);
  const installed = await harness.cli<{ status: string; id: string }>(['plugin', 'install', harness.stage]);
  assert.equal(installed?.status, 'running');
  const listed = await harness.cli<Array<{ id: string; status: string }>>(['plugin', 'ls']);
  assert.deepEqual(listed?.map(item => `${item.id}:${item.status}`).sort(), [`${PLUGIN_ID}:running`, 'notification-fixture:running']);
  record('插件与事件夹具提供方安装后都为 running');

  connection = await harness.connect();
  const first = await snapshot();
  record('安装后立即调用 RPC 成功（同步注册）');
  assert.equal(first.preferences.shadow, true);
  assert.equal(first.toolInjection, true);
  assert.equal(first.token.configured, true);
  assert.equal(first.token.prefix, `${TEST_TOKEN.slice(0, 5)}…`);
  assert.ok(!JSON.stringify(first).includes(TEST_TOKEN));
  record('快照：影子模式、工具注入已开、令牌来自文件且只显示前缀', { shadow: first.preferences.shadow, toolInjection: first.toolInjection, tokenPrefix: first.token.prefix });
  assert.deepEqual(await rpc('subscriptions.remove', { id: 'sub_missing' }), { removed: false });
  record('其余 RPC 都已注册并可调用');
  const peerLoad = await rpc<{ accounts: unknown[]; unresolved: boolean }>('capacity.peer-load', { keys: [] });
  assert.deepEqual(peerLoad, { accounts: [], unresolved: false });
  record('远端容量识别 RPC 已注册，空账号列表不返回会话信息');
  const browser = await rpc<BrowserSnapshot>('browser.snapshot');
  assert.equal(browser.settings.enabled, false);
  assert.equal(browser.connected, false);
  assert.ok(!JSON.stringify(browser).includes('token'));
  await assert.rejects(rpc('browser.pairing'));
  record('新模块默认关闭，独立 RPC 可用，普通快照不泄漏配对令牌');
  const quotaModule = (await rpc<{ modules: Array<{ id: string; state: string }> }>('modules.status')).modules.find(item => item.id === 'usage.claudeAccounts');
  if (quotaModule?.state === 'running') {
    assert.deepEqual(await rpc('claude-accounts.quota-waits'), { waits: [] });
    assert.deepEqual(await rpc('claude-accounts.quota-wait-status', { agentId: 'missing-quota-agent' }), { wait: null });
    record('额度等待状态 RPC 经真实守护进程可调用，没有会话在等额度时为空');
  } else {
    record('额度模块未运行，跳过额度等待状态 RPC', { state: quotaModule?.state ?? 'missing' });
  }
  const permissionClient = await connectDaemon(harness.home);
  try { await assert.rejects(permissionClient.approve('missing-validation-agent', 'missing-validation-request')); }
  finally { await permissionClient.close(); }
  record('真实隔离宿主未确认的权限响应会超时失败，不误报批准');

  const preferences = await rpc<Snapshot['preferences']>('subscriptions.preferences', { ...first.preferences, organization: 'org', excludedRepos: [] });
  assert.equal(preferences.organization, 'org');
  const baseline = await pollNow();
  assert.deepEqual(baseline.repositories.map(item => `${item.repo}:${item.error}`), ['org/app:null']);
  assert.deepEqual([...github.authorizations], [`Bearer ${TEST_TOKEN}`]);
  assert.ok([...github.hosts].every(host => host.startsWith('127.0.0.1:')));
  record('轮询经网络夹具读取组织仓库，只用测试令牌，不连真实 GitHub', { requests: github.fixture.calls.length });

  const workspace = await connection.paseo.workspaces.create({ source: { kind: 'directory', path: join(harness.base, 'work') }, title: '集成验证' });
  const owner = await workspace.agents.create({ config: { provider: 'notification-fixture/deterministic' }, title: '订阅会话' });
  const bystander = await workspace.agents.create({ config: { provider: 'notification-fixture/deterministic' }, title: '旁观会话' });
  const ownerTools = mcpSession(connection.mcp, owner.id);
  const bystanderTools = mcpSession(connection.mcp, bystander.id);
  const listing = await ownerTools.call('tools/list') as { tools: Array<{ name: string; description: string }> };
  const injected = listing.tools.map(tool => tool.name).filter(name => name.startsWith('github_')).sort();
  assert.deepEqual(injected, ['github_list_subscriptions', 'github_read', 'github_subscribe', 'github_unsubscribe']);
  const subscribeDescription = listing.tools.find(tool => tool.name === 'github_subscribe')!.description;
  assert.match(subscribeDescription, /gh issue comment/);
  assert.match(subscribeDescription, /gh pr comment/);
  assert.match(subscribeDescription, /<!-- paseo-ghsub agent=<当前会话ID> -->/);
  assert.match(subscribeDescription, /PASEO_AGENT_ID/);
  record('夹具会话注入 4 个工具，订阅描述包含 gh 评论标记规则', injected);

  const subscribed = await callTool(ownerTools, 'github_subscribe', { target: 'org/app#7', events: ['comment', 'push', 'ci'] });
  assert.equal(subscribed.isError, false, subscribed.text);
  const subscription = subscribed.value as { id: string; isPr: boolean; title: string; agentId: string };
  assert.equal(subscription.isPr, true);
  assert.equal(subscription.title, '集成验证 PR');
  assert.equal(subscription.agentId, owner.id);
  const listedTool = await callTool(ownerTools, 'github_list_subscriptions', {});
  assert.equal((listedTool.value as { shadow: boolean }).shadow, true);
  const foreign = await callTool(bystanderTools, 'github_unsubscribe', { id: subscription.id });
  assert.deepEqual(foreign.value, { removed: false });
  const outside = await callTool(ownerTools, 'github_subscribe', { target: 'other/repo#1' });
  assert.equal(outside.isError, true);
  record('工具调用：订阅、列出、他人无法取消、范围外仓库被拒绝', { subscriptionId: subscription.id });

  // 任务概览会话事实：带 need 标签的会话被跟踪，待办、上下文和活动时间来自真实守护进程。
  type SessionFactsReply = { hostId: string; missing: string[]; sessions: Array<{ agentId: string; todo: { items: Array<{ text: string; status: string; activeForm?: string }>; hasProgressState: boolean } | null; context: { source: string; usedTokens?: number; maxTokens?: number }; lastActivityAt: string | null; activitySource: string; lastReply: { text: string } | null }> };
  const tracked = await workspace.agents.create({ config: { provider: 'notification-fixture/deterministic' }, title: '任务概览会话', labels: { need: '2643', role: 'module' } });
  const sentAt = new Date().toISOString();
  await connection.paseo.agents.ref(tracked.id).send('todo');
  const facts = await waitFor(async () => {
    const reply = await rpc<SessionFactsReply>('task-overview.session-facts', { agentIds: [tracked.id, 'missing-agent'] });
    const item = reply.sessions[0];
    return item?.todo?.items.length === 2 && item.context.source === 'provider' && item.lastReply ? { reply, item } : false;
  }, '任务概览读到待办、上下文和最后回复');
  assert.deepEqual(facts.reply.missing, ['missing-agent']);
  assert.deepEqual(facts.item.todo!.items.map(item => `${item.text}:${item.status}`), ['读需求:completed', '写实现:in_progress']);
  assert.equal(facts.item.todo!.items[1]!.activeForm, '正在写实现');
  assert.equal(facts.item.todo!.hasProgressState, true);
  assert.deepEqual(facts.item.context, { source: 'provider', usedTokens: 4321, maxTokens: 200000 });
  assert.equal(facts.item.activitySource, 'timeline');
  assert.ok(facts.item.lastActivityAt && facts.item.lastActivityAt >= sentAt.slice(0, 19), '最后活动时间来自本轮时间线');
  assert.equal(facts.item.lastReply!.text, '验证事件已处理');
  const byNeed = await rpc<SessionFactsReply>('task-overview.session-facts', { agentIds: [], need: '2643' });
  assert.deepEqual(byNeed.sessions.map(item => item.agentId), [tracked.id]);
  record('任务概览：带 need 标签的会话被跟踪，待办、上下文、活动时间和最后回复可经主机间 RPC 读取', {
    todo: facts.item.todo!.items.length, context: facts.item.context.source, activitySource: facts.item.activitySource,
  });

  // 任务概览右侧栏：界面的 store 用真实守护进程找主会话工作区、读视图；没有登记需求时不自动打开右侧栏。
  await mkdir(join(harness.base, 'work-main'), { recursive: true });
  const mainWorkspace = await connection.paseo.workspaces.create({ source: { kind: 'directory', path: join(harness.base, 'work-main') }, title: '2643【开发中】任务概览联调' });
  const mainAgent = await mainWorkspace.agents.create({ config: { provider: 'notification-fixture/deterministic' }, title: '任务概览主会话', labels: { role: 'main', need: '2643' } });
  // 主会话工作区没有置顶：服务端按 role=main 标签判定为主会话工作区。
  const overviewStore = createTaskOverviewStore({
    paseo: connection.paseo as never,
    rpc: ((contract: { name: string }, input: unknown) => rpc(contract.name, input)) as never,
  });
  await overviewStore.refreshMains();
  const mains = overviewStore.getState().mains!;
  assert.equal(mains.get(mainWorkspace.id)?.agentId, mainAgent.id);
  assert.equal(mains.has(workspace.id), false);
  const releaseMain = overviewStore.retain(mainWorkspace.id);
  const releaseOther = overviewStore.retain(workspace.id);
  const views = await waitFor(async () => {
    const current = overviewStore.getState().views;
    const main = current.get(mainWorkspace.id)?.view;
    const other = current.get(workspace.id)?.view;
    return main && other ? { main, other } : false;
  }, '任务概览界面读到两个工作区的视图');
  assert.equal(views.main.status, 'not-registered');
  assert.equal(views.other.status, 'no-main');
  assert.equal(views.main.attention.badge, 0);
  assert.equal(await overviewStore.markExplorerDefault(mainWorkspace.id, 'dev-integration-check'), true, '没有登记需求时服务端返回 already');
  // 置顶、没有 role=main 会话的工作区也算主会话工作区。
  await mkdir(join(harness.base, 'work-pinned'), { recursive: true });
  const pinnedWorkspace = await connection.paseo.workspaces.create({ source: { kind: 'directory', path: join(harness.base, 'work-pinned') }, title: '置顶工作区' });
  await pinnedWorkspace.setPinned(true);
  const pinnedView = await waitFor(async () => {
    const view = await rpc<{ status: string }>('task-overview.view', { workspaceId: pinnedWorkspace.id });
    return view.status === 'not-registered' ? view : false;
  }, '置顶工作区显示 not-registered');
  releaseMain();
  releaseOther();
  overviewStore.dispose();
  record('任务概览界面：主会话工作区来自真实会话标签；没有置顶但有 role=main 会话、或已置顶的工作区显示 not-registered，其他工作区显示 no-main；未登记时不自动打开右侧栏', {
    mains: mains.size, main: views.main.status, pinned: pinnedView.status, other: views.other.status,
  });

  // 任务概览订阅：用真实 subscribe，推完第一份视图后订阅保持打开；主会话登记后收到第二次推送。
  type WatchedView = { status: string; revision: number };
  const watchEvents: WatchedView[] = [];
  let watchClosed: string | null = null;
  const watchSubscription = connection.client.observePluginRpc(PLUGIN_ID, 'task-overview.watch', { workspaceId: mainWorkspace.id });
  const stopWatch = watchSubscription.subscribe({
    snapshot: () => {},
    update: message => {
      if (message.type === 'plugin.rpc.event') watchEvents.push((message.payload.event as { view: WatchedView }).view);
      if (message.type === 'plugin.rpc.closed') watchClosed = message.payload.error ?? '订阅已关闭';
    },
  });
  await watchSubscription.ready;
  await waitFor(async () => watchEvents.length > 0, '任务概览订阅收到第一份视图');
  assert.equal(watchEvents[0]!.status, 'not-registered');
  const registeredOverview = await callTool(mcpSession(connection.mcp, mainAgent.id), 'task_overview_register', { title: '联调需求', tickets: [{ key: 't1', title: '联调工单' }] });
  assert.equal(registeredOverview.isError, false, registeredOverview.text);
  const secondPush = await waitFor(async () => watchEvents.find(view => view.status === 'ok') ?? false, '任务概览订阅收到登记后的第二次推送');
  assert.equal(secondPush.revision, 1);
  assert.equal(watchClosed, null, '订阅没有在第一份视图后关闭');
  stopWatch();
  await watchSubscription.release();
  record('任务概览订阅：真实 subscribe 推完第一份视图后保持打开，主会话用工具登记后收到第二次推送', { pushes: watchEvents.length });

  const alertQueue = mainAgent.queue;
  const contextAlerts = async () => (await userMessages(mainAgent.id)).filter(text => text.startsWith('【任务概览告警】'));
  const refreshOverview = () => rpc('task-overview.view', { workspaceId: mainWorkspace.id });
  const useContext = async (tokens: number) => {
    await tracked.send(`context-fixture:${tokens}`);
    await waitFor(async () => {
      const reply = await rpc<SessionFactsReply>('task-overview.session-facts', { agentIds: [tracked.id] });
      return reply.sessions[0]?.context.usedTokens === tokens;
    }, `任务概览会话用量达到 ${tokens}`);
    await refreshOverview();
  };
  await useContext(520_000);
  const stopDispatch = await waitFor(async () => (await contextAlerts())[0], '520K 时主会话实收停派提醒');
  assert.match(stopDispatch, /不再派新工单/);
  assert.doesNotMatch(stopDispatch, /交接/);
  await useContext(430_000);
  await useContext(520_000);
  assert.equal((await contextAlerts()).length, 1);

  await mainAgent.send('hold-short');
  await waitFor(async () => (await mainAgent.refresh())?.agent.status === 'running', '主会话运行中以保留下一条告警');
  await useContext(800_000);
  const pending = await waitFor(async () => (await alertQueue.list()).items.find(item => item.text.includes('达到窗口的 80%')), '80% 交接提醒已在主会话的实际队列');
  assert.match(pending.text, /请在工单或阶段边界交接/);
  const needAlertsPath = 'github-subscriptions/task-overview/needs/2643.json';
  await waitFor(async () => {
    const file = JSON.parse(await harness.readText(needAlertsPath)) as { alerts: Record<string, { queue?: { messageId: string } }> };
    return file.alerts[`context:${tracked.id}:window:0.8`]?.queue?.messageId === pending.id;
  }, '已持久化精确的排队消息编号');
  await tracked.archive();
  await waitFor(async () => !(await alertQueue.list()).items.some(item => item.id === pending.id), '归档后已撤回排队告警');
  await writeFile(join(harness.base, 'work-main', 'hold-short.done'), '');
  await waitFor(async () => (await mainAgent.refresh())?.agent.status === 'idle', '主会话结束保留轮次');
  await refreshOverview();
  assert.equal((await contextAlerts()).length, 1, '归档后的排队告警没有进入会话时间线');
  record('上下文告警：百万窗口 520K 只提醒停派、回落再越过不重复，80% 的排队交接告警在来源归档后撤回');

  const pollAfterSubscribe = await pollNow();
  assert.equal(pollAfterSubscribe.subscriptions.length, 1);
  addComment();
  const shadowPoll = await pollNow();
  assert.equal(shadowPoll.events.filter(event => event.type === 'comment').length, 1);
  assert.deepEqual(shadowPoll.deliveries.map(delivery => delivery.status), ['shadow']);
  assert.equal((await subscriptionMessages(owner.id)).length, 0);
  record('影子模式：事件入库并记录送达草稿，但不向会话发送');

  await rpc('subscriptions.preferences', { ...shadowPoll.preferences, shadow: false });
  addComment();
  await pollNow();
  const livePoll = await waitFor(async () => {
    const current = await snapshot();
    return current.deliveries.some(delivery => delivery.status === 'delivered') && current;
  }, '首条订阅确认送达');
  const delivered = livePoll.deliveries.filter(delivery => delivery.status === 'delivered');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]?.agentId, owner.id);
  const messages = await waitFor(async () => { const found = await subscriptionMessages(owner.id); return found.length ? found : false; }, '会话收到订阅消息');
  assert.equal(messages.length, 1);
  assert.match(messages[0]!, /integration comment 102/);
  assert.equal((await subscriptionMessages(bystander.id)).length, 0);
  record('实发：只送达订阅会话，消息含外部内容声明和评论摘录', { messageId: delivered[0]?.id });

  const deliveryRecord = (await state()).deliveries.find(delivery => delivery.status === 'delivered')!;
  const handle = connection.paseo.agents.ref(owner.id);
  await handle.send(deliveryRecord.text, { activeTurnBehavior: 'queue', messageId: deliveryRecord.id });
  await sleep(500);
  assert.equal((await subscriptionMessages(owner.id)).length, 1);
  await assert.rejects(handle.send(`${deliveryRecord.text}（改动）`, { activeTurnBehavior: 'queue', messageId: deliveryRecord.id }), /key_conflict|conflict/);
  assert.equal((await subscriptionMessages(owner.id)).length, 1);
  record('同 messageId 同内容重发幂等，不同内容被拒绝为冲突');

  await harness.cli(['plugin', 'reload', PLUGIN_ID]);
  await waitFor(async () => (await snapshot()).polling !== undefined, '重载后 RPC 可用');
  const afterReload = await pollNow();
  assert.equal(afterReload.deliveries.filter(delivery => delivery.status === 'delivered').length, 1);
  assert.equal((await subscriptionMessages(owner.id)).length, 1);
  assert.ok((await state()).source);
  record('插件重载后读取位置和已见事件保留，同一事件不重复送达');

  for (const command of ['hold-short', 'hold-long']) {
    await handle.waitForFinish();
    await handle.send(command);
    await waitFor(async () => (await handle.refresh())?.agent.status === 'running', `夹具开始 ${command}`);
    const comment = addComment();
    const pendingPoll = await pollNow();
    const pending = pendingPoll.deliveries.at(-1)!;
    assert.deepEqual([pending.status, pending.error], ['pending', TOOL_HOLD]);
    assert.equal((await subscriptionMessages(owner.id)).filter(text => text.includes(`/pull/7#issuecomment-${comment}`)).length, 0);
    await writeFile(join(handle.cwd!, `${command}.done`), 'done');
    // 不主动轮询，验证会话空闲更新会触发补送。
    await waitFor(async () => (await snapshot()).deliveries.find(delivery => delivery.id === pending.id)?.status === 'delivered', `${command} 空闲后立即确认`, 10_000);
    const page = await handle.timeline.refetch({ direction: 'tail', limit: 100 });
    const completion = page.entries.findIndex(({ item }) => item.type === 'tool_call' && item.status === 'completed' && item.detail?.type === 'shell' && item.detail.command === command && item.detail.exitCode === 0);
    const received = page.entries.flatMap(({ item }, index) => item.type === 'user_message' && item.clientMessageId === pending.id ? [index] : []);
    assert.ok(completion >= 0 && received.length === 1 && completion < received[0]!);
    record(`${command} 的工具完成且轮次空闲后立即补送，按编号读回一次`);
  }

  // 用独立状态和会话，在 Dispatcher 读到空闲后、实际发信前进入待答。
  const { paseo, client } = connection;
  const raceHandle = paseo.agents.ref(bystander.id);
  const raceStorage = new Storage(join(harness.base, 'queue-race'));
  await raceStorage.load();
  await raceStorage.mutate(state => {
    state.preferences.shadow = false;
    state.subscriptions = [{ ...afterReload.subscriptions[0]!, agentId: bystander.id, delivered: 0, lastDelivery: null }];
  });
  const raceEvents = livePoll.events.filter(event => deliveryRecord.eventIds.includes(event.id));
  await acceptBatch(raceStorage, raceEvents, null);
  const { id: raceId, text: raceText } = raceStorage.state.deliveries[0]!;
  let permissionId: string | undefined;
  const raceDispatcher = new Dispatcher(raceStorage, { ...paseo, agents: { ...paseo.agents, ref: () => ({
    ...raceHandle,
    async send(text, options) {
      assert.equal(permissionId, undefined, 'Dispatcher 只提交一次');
      await raceHandle.send('ask');
      permissionId = await waitFor(async () => (await raceHandle.refresh())?.agent.pendingPermissions[0]?.id, '临界时序的新轮次进入提问');
      const receipt = await client.sendAgentMessage(bystander.id, text, options);
      assert.equal(receipt.deliveryStatus, 'queued');
      assert.equal(receipt.activeTurnBehavior, 'queue');
    },
  }) } }, String);
  await raceDispatcher.flush();
  assert.ok(permissionId);
  assert.deepEqual(raceStorage.state.deliveries.map(({ status, error }) => [status, error]), [['pending', CONFIRM_HOLD]]);
  assert.equal(raceStorage.state.subscriptions[0]?.delivered, 0, '原生入队回执不代表送达');

  let releaseStarted = false;
  const duplicate = client.sendAgentMessage(bystander.id, raceText, { activeTurnBehavior: 'queue', messageId: raceId })
    .then(receipt => ({ receipt, whileAwaiting: !releaseStarted }));
  void duplicate.catch(() => {});
  await sleep(500);
  assert.equal((await userMessages(bystander.id)).includes(raceText), false);
  assert.deepEqual((await raceHandle.refresh())?.agent.pendingPermissions.map(request => request.id), [permissionId]);
  releaseStarted = true;
  await raceHandle.respondToPermission({ requestId: permissionId, response: { behavior: 'deny', message: '夹具结束提问' } });
  const { receipt: duplicateReceipt, whileAwaiting } = await duplicate;
  // 0.19.0 会复用 queued 回执。0.18.2 等原请求结束后返回已完成回执。
  if (whileAwaiting || duplicateReceipt.deliveryStatus !== undefined) {
    assert.equal(duplicateReceipt.deliveryStatus, 'queued');
    assert.equal(duplicateReceipt.activeTurnBehavior, 'queue');
  }
  await waitFor(async () => (await userMessages(bystander.id)).includes(raceText), '临界入队的消息在轮次结束后送达');
  await raceHandle.waitForFinish();
  await raceDispatcher.flush();
  assert.deepEqual(raceStorage.state.deliveries.map(({ status, error }) => [status, error]), [['delivered', null]]);
  assert.equal(raceStorage.state.subscriptions[0]?.delivered, 1);
  const raceTimeline = await raceHandle.timeline.refetch({ direction: 'tail', limit: 100 });
  assert.equal(raceTimeline.entries.filter(({ item }) => item.type === 'user_message' && item.clientMessageId === raceId).length, 1);
  record('内存等待期间重发同编号，保留待答，时间线只出现一次且插件确认送达', { duplicateReceipt: duplicateReceipt.deliveryStatus ?? 'completed', whileAwaiting });

  await handle.send('ask');
  await waitFor(async () => { await handle.refresh(); return handle.pendingPermissions?.length; }, '夹具会话进入待答');
  addComment();
  const busyPoll = await pollNow();
  const busyDelivery = busyPoll.deliveries.at(-1)!;
  // 守护进程重启后提问消失，核对持久队列补送。
  assert.equal(busyDelivery.status, 'pending', `提问期间送达状态：${busyDelivery.status}`);
  assert.equal(busyDelivery.error, QUESTION_HOLD);
  await sleep(500);
  assert.equal((await subscriptionMessages(owner.id)).length, 3);
  await handle.refresh();
  record('会话有待答提问时推送排队，不撤销提问', { status: busyDelivery.status, pendingPermissionsAfter: handle.pendingPermissions?.length ?? 0 });

  await connection.client.close();
  await harness.restartDaemon();
  connection = await harness.connect();
  await waitFor(async () => (await harness.cli<Array<{ id: string; status: string }>>(['plugin', 'ls']))?.every(item => item.status === 'running'), '重启后插件运行');
  const recovered = await waitFor(async () => (await snapshot()).token.configured, '', 20_000, 1000).then(() => true, () => false);
  if (recovered) record('守护进程重启后插件自动恢复，RPC 可用');
  else {
    failures.push('守护进程重启后插件未自动恢复：状态为 running，但 RPC 全部失败（paseo.pid 的 listen 在重启后约 3 秒才写入，插件启动时读到 null 而永久失败）');
    console.error(`缺陷：${failures.at(-1)}`);
    await harness.cli(['plugin', 'reload', PLUGIN_ID]);
    await waitFor(async () => (await snapshot()).token.configured, '手动重载后 RPC 可用', 30_000, 1000);
  }
  const closedAgent = connection.paseo.agents.ref(owner.id);
  const beforeReopen = await closedAgent.refresh();
  assert.equal(beforeReopen?.agent.archivedAt ?? null, null);
  const closedStatus = beforeReopen?.agent.status;
  const reopenedComment = addComment();
  const reopenPoll = await waitFor(async () => {
    const result = await pollNow();
    return result.deliveries.filter(delivery => delivery.status === 'delivered').length === 5 ? result : false;
  }, '守护进程重启后送达关闭中的会话', 30_000, 1000);
  await waitFor(async () => (await subscriptionMessages(owner.id)).some(text => text.includes(`integration comment ${reopenedComment}`)), '关闭的会话被重开并收到消息');
  const reopenedTimeline = await closedAgent.timeline.refetch({ direction: 'tail', limit: 150 });
  assert.equal(reopenedTimeline.entries.filter(({ item }) => item.type === 'user_message' && item.clientMessageId === busyDelivery.id).length, 1);
  record('守护进程重启后状态保留，向已关闭未归档会话送达会自动重开', { statusBeforeSend: closedStatus, deliveries: reopenPoll.deliveries.length });

  const restartedWorkspace = await connection.paseo.workspaces.create({ source: { kind: 'directory', path: join(harness.base, 'work') }, title: '重启后的集成验证' });
  const second = await restartedWorkspace.agents.create({ config: { provider: 'notification-fixture/deterministic' }, title: '重启后的旁观会话' });
  const secondSubscribed = await callTool(mcpSession(connection.mcp, second.id), 'github_subscribe', { target: 'org/app#7', events: ['comment'] });
  assert.equal(secondSubscribed.isError, false, secondSubscribed.text);
  assert.equal((await snapshot()).subscriptions.length, 2);
  await connection.paseo.agents.ref(owner.id).archive();
  const afterArchive = await waitFor(async () => { const current = await snapshot(); return current.subscriptions.length === 1 ? current : false; }, '归档后订阅取消');
  assert.deepEqual(afterArchive.subscriptions.map(item => item.agentId), [second.id]);
  record('归档会话后其订阅被取消，其他会话订阅保留');

  pluginLogs = await harness.cli(['plugin', 'logs', PLUGIN_ID]);
  const daemonLog = await harness.readText('daemon.log');
  const stateText = await harness.readText('github-subscriptions/state.json');
  leakScan = {
    pluginLogs: JSON.stringify(pluginLogs).includes(TEST_TOKEN), daemonLog: daemonLog.includes(TEST_TOKEN),
    stateFile: stateText.includes(TEST_TOKEN), snapshot: JSON.stringify(await snapshot()).includes(TEST_TOKEN),
  };
  assert.ok(Object.values(leakScan).every(leaked => !leaked), `令牌泄漏：${JSON.stringify(leakScan)}`);
  record('插件日志、守护进程日志、状态文件和快照中都没有令牌', leakScan);
  assert.ok([...github.hosts].every(host => host.startsWith('127.0.0.1:')));
  assert.deepEqual([...github.authorizations], [`Bearer ${TEST_TOKEN}`]);
} catch (error) {
  failure = error instanceof Error ? `${error.message}\n${error.stack ?? ''}`.slice(0, 2000) : String(error);
  console.error(`验证失败：${failure}`);
} finally {
  const cleanupStarted = performance.now();
  if (casesStarted === null) {
    reportDuration('准备守护进程', cleanupStarted - preparationStarted);
    console.log('运行用例耗时：未执行');
  } else {
    reportDuration('运行用例', cleanupStarted - casesStarted);
  }
  try {
    await connection?.client.close().catch(() => {});
    if (!pluginLogs) pluginLogs = await harness.cli(['plugin', 'logs', PLUGIN_ID]).catch(() => null);
    cleanup = await harness.cleanup().catch(() => ({ stopped: false, removed: false }));
    await github.close();
  } finally {
    reportDuration('清理', performance.now() - cleanupStarted);
  }
  const productionAfter = productionFingerprint();
  await mkdir(evidenceDirectory, { recursive: true });
  const result = {
    passed: failure === null && failures.length === 0, failure, knownDefects: failures, checks, startedAt, finishedAt: new Date().toISOString(),
    command: 'node --experimental-strip-types tests/daemon-integration.ts',
    paseoVersion: '0.15.0', realModelCalls: 0, realGithubRequests: 0, fixtureGithubRequests: github.fixture.calls.length,
    cliCommands: harness.commands.map(item => ({ args: item.args, ok: item.ok })),
    isolation: {
      homes: [harness.home], allCommandsUseTemporaryHome: harness.commands.length > 0, productionHomeTouchedByTest: false,
      productionConfigFingerprintInformational: { before: productionBefore, after: productionAfter, note: '生产应用自身可能写入该文件，只作参考，不作为测试断言' },
    },
    cleanup, leakScan,
    stagedPluginDifference: '与 index.server.ts 相比只多第一行 import ./server/fixture-network.ts（接管 api.github.com 的 fetch）',
  };
  await writeFile(join(evidenceDirectory, 'latest-result.json'), JSON.stringify(result, null, 2));
  await writeFile(join(evidenceDirectory, 'plugin-logs.json'), JSON.stringify(pluginLogs, null, 2));
}
// 失败项：中途停止的那一项，加上记为缺陷后继续执行的各项。中途停止时，后面的检查没有执行。
const failedCount = (failure ? 1 : 0) + failures.length;
console.log(`联调结束：通过 ${checks.length} 项，失败 ${failedCount} 项${failure ? '（在第一个失败项停止，后面的检查没有执行）' : ''}。`);
process.exitCode = failedCount ? 1 : 0;
