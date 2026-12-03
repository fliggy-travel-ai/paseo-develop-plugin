import { measureTask } from '../../core/call-timing.ts';
import { join } from 'node:path';
import { defineAgentTool, type AgentToolContext, type AgentToolDefinition } from '@getpaseo/plugin/server';
import type { PaseoApi } from '@getpaseo/client';
import {
  GetInputSchema,
  RegisterInputSchema,
  TASK_OVERVIEW_TOOL_NAMES,
  UpdateInputSchema,
  taskOverviewEvents,
  taskOverviewMarkExplorerDefault,
  taskOverviewRequestLink,
  taskOverviewView,
  taskOverviewWatch,
} from '../../../shared/task-overview.ts';
import { DeadlineError, deadline } from '../../core/hosts.ts';
import { summarizeError } from '../../core/modules.ts';
import { sessionRoles } from '../../core/session-roles.ts';
import { isMainInstance, mainOf, type Context, type Module } from '../types.ts';
import { decideInjection } from './access.ts';
import { FactsCollector, SESSION_FACTS_RPC } from './collect.ts';
import { TASK_OVERVIEW_SECTION_DEFAULT, TaskOverviewSectionSchema, thresholdsOf, type TaskOverviewSection } from './config.ts';
import type { SnapshotLike } from './fallback.ts';
import { PrTracker } from './pr.ts';
import { REGISTRATION_REMINDER_INTERVAL_MS, registrationReminders } from './registration-reminders.ts';
import { RegistryService, type SessionInfo } from './service.ts';
import { NeedStore } from './store.ts';

const OPEN_HOOK_TIMEOUT_MS = 2000;
const PAGE_LIMIT = 100;
const MAX_PAGES = 5;

type DaemonClient = Awaited<ReturnType<Context['services']['daemon']['ready']>>['client'];
type AgentsClient = Pick<DaemonClient, 'fetchAgents' | 'fetchAgent'>;

/** 带 `need=<need>` 或 `issue=<need>` 标签的会话（含归档），加上 `ids` 中能找到的会话。 */
async function listNeedAgents(client: AgentsClient, need: string, ids: readonly string[]): Promise<SnapshotLike[]> {
  const byId = new Map<string, SnapshotLike>();
  for (const labels of [{ need }, { issue: need }] as Record<string, string>[]) {
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await client.fetchAgents({ includeBackground: true, filter: { labels, includeArchived: true }, page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) } });
      for (const entry of result.entries) byId.set(entry.agent.id, entry.agent as SnapshotLike);
      if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor || result.pageInfo.nextCursor === cursor) break;
      cursor = result.pageInfo.nextCursor;
    }
  }
  for (const id of ids) {
    if (byId.has(id)) continue;
    const found = await client.fetchAgent(id).catch(() => null);
    if (found?.agent) byId.set(found.agent.id, found.agent as SnapshotLike);
  }
  return [...byId.values()];
}

/** 工作区里是否有未归档、带 `role=main` 标签的会话。复用共享守护进程连接。 */
async function hasMainSession(client: AgentsClient, workspaceId: string): Promise<boolean> {
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await client.fetchAgents({ includeBackground: true, filter: { labels: { role: 'main' }, includeArchived: false }, page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) } });
    if (result.entries.some(entry => entry.agent.workspaceId === workspaceId && !entry.agent.archivedAt)) return true;
    if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor || result.pageInfo.nextCursor === cursor) return false;
    cursor = result.pageInfo.nextCursor;
  }
  return false;
}

function sessionInfo(agent: { id: string; workspaceId?: string | null; title?: string | null; labels?: Record<string, string>; archivedAt?: string | null } | null | undefined): SessionInfo | null {
  return agent ? { agentId: agent.id, workspaceId: agent.workspaceId ?? null, title: agent.title ?? null, labels: { ...(agent.labels ?? {}) }, archivedAt: agent.archivedAt ?? null } : null;
}

/** 等到 signal 中止；已中止时立即返回。 */
export function untilAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
}

/** 执行工具时用 `context.paseo` 重读调用方，工具上下文里的 `agent` 没有标签。 */
async function readCaller(paseo: PaseoApi, agentId: string): Promise<SessionInfo | null> {
  try { return sessionInfo((await paseo.agents.ref(agentId).refresh())?.agent); }
  catch { return null; }
}

/**
 * 任务概览需求登记（fliggy-travel-ai/deepseek-harness#2643 工单 3）。
 * 给主会话注入三个会话工具，保存需求文件，汇总两台主机的会话事实推导视图，写事件，读主会话登记的合并请求状态，
 * 提供界面 RPC `task-overview.view`、订阅 `task-overview.watch` 和复盘 RPC `task-overview.events`。
 */
export const taskOverviewRegistryModule: Module<TaskOverviewSection> = {
  id: 'taskOverview.registry',
  label: '任务概览需求登记',
  defaultEnabled: true,
  appliesTo: isMainInstance,
  config: { section: 'taskOverview', spec: { schema: TaskOverviewSectionSchema, fallback: TASK_OVERVIEW_SECTION_DEFAULT } },
  register(context) {
    const { server, services, config, machine } = context;
    const main = mainOf(context);
    const store = new NeedStore(join(context.stateDirectory, 'task-overview', 'needs'));
    const log = (line: string) => console.error(`[开发自动化·任务概览] ${line}`);
    const registration = registrationReminders(context, store, log);

    const collector = new FactsCollector({
      selfHost: async () => (await main.readyHosts()).selfHost(),
      hosts: async () => (await main.readyHosts()).hosts(),
      localService: () => main.taskOverviewSessions,
      localAgents: async (need, ids) => listNeedAgents((await services.daemon.ready()).client, need, ids),
      remoteFacts: async (hostId, agentIds, need) => (await main.readyHosts()).invokePlugin(hostId, SESSION_FACTS_RPC, { agentIds: [...agentIds], need }, config.remoteTimeoutMs),
      remoteAgents: async (hostId, need, ids) => {
        const hosts = await main.readyHosts();
        return deadline(hosts.withHost(hostId, client => listNeedAgents(client, need, ids)), config.remoteTimeoutMs);
      },
      isTimeout: error => error instanceof DeadlineError,
      now: Date.now,
    });

    const prs = new PrTracker({
      available: () => main.isModuleRunning('github', machine),
      remaining: async () => (await main.github()).vault.status.remaining,
      read: async (target, resource) => (await main.github()).read(target, resource),
      now: Date.now,
    }, config.prMinRateRemaining);

    const service = new RegistryService(store, {
      now: Date.now,
      selfHostId: async () => (await (await main.readyHosts()).selfHost()).id,
      readRoles: () => sessionRoles(services.home).read(),
      hasMainSession: async workspaceId => hasMainSession((await services.daemon.ready()).client, workspaceId),
      workspaceTitle: async workspaceId => {
        const { client } = await services.daemon.ready();
        const result = await client.fetchWorkspaces({ includeBackground: true, filter: { idPrefix: workspaceId, includeBackground: true }, page: { limit: 20 } });
        return result.entries.find(entry => entry.id === workspaceId)?.name ?? null;
      },
      readSession: async agentId => sessionInfo((await (await services.daemon.ready()).client.fetchAgent(agentId))?.agent),
      collect: file => collector.collect(file),
      prs: () => prs.snapshot(),
      sendMessage: async (agentId, text) => { await (await services.daemon.ready()).client.sendAgentMessage(agentId, text, { activeTurnBehavior: 'steer' }); },
      log,
      forgetNeed: need => collector.forget(need),
    }, thresholdsOf(config), { retentionDays: config.retentionDays });

    main.taskOverviewRegistry = service;

    // 界面与复盘 RPC
    server.handle(taskOverviewView, async ({ workspaceId }) => service.view(workspaceId));
    // SDK 规定：处理函数返回的 Promise 结束时订阅关闭。所以推完第一份视图后一直等到 signal 中止
    // （订阅方释放、断线或插件停止）再返回，之后的变化由 refreshWorkspace 推送。
    server.handle(taskOverviewWatch, async ({ workspaceId }, { push, signal }) => {
      await service.watch(workspaceId, view => push({ view }), signal);
      await untilAborted(signal);
    });
    server.handle(taskOverviewEvents, async ({ need, since }) => service.events(need, since));
    server.handle(taskOverviewMarkExplorerDefault, async ({ workspaceId, deviceKey }) => service.markExplorerDefault(workspaceId, deviceKey));
    server.handle(taskOverviewRequestLink, async ({ workspaceId, agentId, ticket }) => service.requestLink(workspaceId, agentId, ticket));

    // 会话工具
    const run = async (operation: () => Promise<{ text: string; isError?: boolean }>) => {
      try { return await operation(); }
      catch (error) { return { text: `任务概览工具出错：${summarizeError(error)}`, isError: true }; }
    };
    const tools: AgentToolDefinition[] = [
      defineAgentTool({
        name: TASK_OVERVIEW_TOOL_NAMES.register,
        title: '登记任务概览拓扑',
        description: '主会话登记本需求的任务拓扑（需求名称、工单、依赖、关联会话），显示在右侧栏「任务概览」。需求键取本会话的 need 标签（没有时取 issue），只能写自己的需求；要求本会话带 role=main 标签。按工单 key 新增或更新，没写的可选字段保持原值；dependsOn 引用不存在的键或成环时整批拒绝。removeMissing=true 删除列表外的工单（必须带 baseRevision，仍有活动会话关联的工单不删）。返回新版本号、工单数、依赖数和未关联任务的子会话。',
        input: RegisterInputSchema,
        execute: (input, toolContext: AgentToolContext) => run(async () => service.register(await readCaller(toolContext.paseo, toolContext.agent.id), input)),
      }),
      defineAgentTool({
        name: TASK_OVERVIEW_TOOL_NAMES.update,
        title: '登记任务概览状态变化',
        description: '主会话登记插件推不出的状态变化：工单被阻塞（blockedNeeds 写需要人做什么）、等待（waitingKind 和 waitingFor）、完成、auto 回到推导；补关联或解除会话；合并请求链接；交接和接替；验收录屏轮次；按仓库的细分阶段；阶段退回；确认或解除兜圈子。需求的主阶段从工作区名解析，不在这里登记。一批变化缺必填字段或工单键不存在时整批拒绝。重试时带同一个 opId 不会重复写入；带 baseRevision 且与当前版本不一致时拒绝。要求本会话带 role=main 标签。',
        input: UpdateInputSchema,
        execute: (input, toolContext: AgentToolContext) => run(async () => service.update(await readCaller(toolContext.paseo, toolContext.agent.id), input)),
      }),
      defineAgentTool({
        name: TASK_OVERVIEW_TOOL_NAMES.get,
        title: '读取任务概览',
        description: '读回本需求的任务概览（压缩 Markdown）：阶段、每个工单的状态和说明行、卡点、未关联任务的子会话。include 可加 sessions（每个子会话一行）、context（上下文用量、来源和 smart zone 提示，派发和续派前抄进简报）、events（事件列表，可用 eventsSince 只取之后的事件）。需求键取本会话的 need 标签（没有时取 issue）。',
        input: GetInputSchema,
        execute: (input, toolContext: AgentToolContext) => run(async () => service.get(await readCaller(toolContext.paseo, toolContext.agent.id), input)),
      }),
    ];

    const removeOpen = server.addHook('agent.open.before', async ({ request }) => {
      if (request.purpose === 'history') return request;
      const session = { agentId: request.agentId, workspaceId: request.workspaceId ?? null, title: request.title ?? null, labels: request.labels ?? {} };
      const inject = await deadline(decideInjection(session, {
        readRoles: () => sessionRoles(services.home).read(),
        fetchAgent: async agentId => {
          // 连接尚未就绪时不把等待带入打开会话的路径。
          const client = services.daemon.current()?.client;
          if (!client) throw new Error('守护进程尚未就绪');
          const found = await client.fetchAgent(agentId, { timeout: OPEN_HOOK_TIMEOUT_MS });
          return found?.agent ? { workspaceId: found.agent.workspaceId, archivedAt: found.agent.archivedAt ?? null } : null;
        },
      }), OPEN_HOOK_TIMEOUT_MS).catch(() => false);
      if (!inject) return request;
      const missing = tools.filter(tool => !request.tools.some(existing => existing.name === tool.name));
      return missing.length ? { ...request, tools: [...request.tools, ...missing] } : request;
    });

    // 定时：有订阅的工作区每 activePollSeconds 推送变化；全部需求每 idlePollSeconds 推导并写事件；合并请求每 prPollMinutes 读一次。
    let stopped = false;
    let activeBusy = false;
    let idleBusy = false;
    let reminderBusy = false;
    const pending = new Set<Promise<unknown>>();
    const runTick = (name: string, task: () => Promise<unknown>) => {
      const promise = measureTask(name, task).catch(error => { if (!stopped) log(`后台推导失败：${summarizeError(error)}`); });
      pending.add(promise);
      void promise.finally(() => pending.delete(promise));
    };
    const activeTimer = setInterval(() => {
      if (stopped || activeBusy) return;
      activeBusy = true;
      runTick('refresh-watched-workspaces', async () => {
        try { for (const workspaceId of service.watchedWorkspaces()) if (!stopped) await service.refreshWorkspace(workspaceId); }
        finally { activeBusy = false; }
      });
    }, config.activePollSeconds * 1000);
    const idleTimer = setInterval(() => {
      if (stopped || idleBusy) return;
      idleBusy = true;
      runTick('refresh-needs', async () => { try { await service.refreshAll(); } finally { idleBusy = false; } });
    }, config.idlePollSeconds * 1000);
    const prTimer = setInterval(() => {
      if (stopped) return;
      runTick('refresh-pull-requests', async () => { await service.scan(); await prs.refresh(service.prUrls()); });
    }, config.prPollMinutes * 60_000);
    const reminderTimer = setInterval(() => {
      if (stopped || reminderBusy) return;
      reminderBusy = true;
      runTick('check-registration-reminders', () => registration.check().finally(() => { reminderBusy = false; }));
    }, REGISTRATION_REMINDER_INTERVAL_MS);
    activeTimer.unref?.();
    idleTimer.unref?.();
    prTimer.unref?.();
    reminderTimer.unref?.();
    runTick('refresh-pull-requests', async () => { await service.scan(); await prs.refresh(service.prUrls()); });

    return async () => {
      // 先同步停掉服务和合并请求读取，后台推导在下一个检查点退出，再等进行中的任务。
      stopped = true;
      registration.stop();
      service.halt();
      prs.stop();
      clearInterval(activeTimer);
      clearInterval(idleTimer);
      clearInterval(prTimer);
      clearInterval(reminderTimer);
      removeOpen();
      if (main.taskOverviewRegistry === service) main.taskOverviewRegistry = null;
      await Promise.allSettled([...pending]);
      await service.stop();
    };
  },
};
