import { z } from 'zod';
import { taskOverviewSessionFacts } from '../../../shared/task-overview.ts';
import { deadline } from '../../core/hosts.ts';
import { summarizeError } from '../../core/modules.ts';
import { isMainInstance, mainOf, type Context, type Module } from '../types.ts';
import { SessionFactsCollector, type SessionsPort, PROVIDER_REFRESH_MS, type TimelineEvent, type TimelineItemLike, type TrackedAgent } from './collector.ts';

/**
 * `machine.json` 区块 `taskOverviewSessions`：
 * - `maxSubscriptions`：同时订阅时间线的会话数上限。
 * - `recentActivityDays`：只按 `need`/`issue` 标签跟踪的会话，最近活动要在这么多天内。
 */
export const TaskOverviewSessionsSectionSchema = z.object({
  maxSubscriptions: z.number().int().min(1).max(500).default(60),
  recentActivityDays: z.number().int().min(1).max(90).default(3),
}).strict();
export type TaskOverviewSessionsSection = z.infer<typeof TaskOverviewSessionsSectionSchema>;
export const TASK_OVERVIEW_SESSIONS_FALLBACK: TaskOverviewSessionsSection = { maxSubscriptions: 60, recentActivityDays: 3 };

type Connection = Awaited<ReturnType<Context['services']['daemon']['ready']>>;
type SnapshotLike = {
  id: string; title: string | null; provider: string; model: string | null; labels?: Record<string, string>;
  workspaceId?: string; status: string; archivedAt?: string | null; createdAt: string; updatedAt: string;
  activeTurn?: { turnId: string; startedAt: string | null } | null; backgroundWork?: { count: number; runningCount?: number };
  pendingPermissions?: readonly { id: string; kind?: string; name?: string; title?: string }[];
  lastUsage?: { inputTokens?: number; contextWindowUsedTokens?: number; contextWindowMaxTokens?: number };
  internal?: boolean; background?: boolean;
};

/** Paseo 会话快照转成采集器需要的字段。 */
export function toTrackedAgent(agent: SnapshotLike): TrackedAgent {
  return {
    id: agent.id,
    title: agent.title,
    provider: agent.provider,
    model: agent.model,
    labels: { ...(agent.labels ?? {}) },
    workspaceId: agent.workspaceId ?? null,
    status: agent.status,
    archivedAt: agent.archivedAt ?? null,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    activeTurn: agent.activeTurn ?? null,
    backgroundWork: agent.backgroundWork ?? null,
    pendingPermissions: (agent.pendingPermissions ?? []).map(request => ({ id: request.id, kind: request.kind, name: request.name, title: request.title ?? null })),
    lastUsage: agent.lastUsage ?? null,
    internal: agent.internal === true,
    background: agent.background === true,
  };
}

/** 时间线订阅事件转成采集器的事件。 */
export function toTimelineEvent(event: { event: { type: string; [key: string]: unknown }; timestamp?: string }): TimelineEvent {
  const type = event.event.type;
  if (type === 'subscription_restored') return { kind: 'restored' };
  if (type === 'replacement') return { kind: 'replacement' };
  if (type === 'rewind') return { kind: 'rewind' };
  if (type === 'error') return { kind: 'error', error: String(event.event.error ?? '') };
  return {
    kind: 'stream',
    event: { type, ...(event.event.item ? { item: event.event.item as TimelineItemLike } : {}), ...(typeof event.event.turnId === 'string' ? { turnId: event.event.turnId } : {}) },
    timestamp: event.timestamp ?? new Date().toISOString(),
  };
}

/** Provider 快照中已停用或状态为 unavailable 的 Provider。加载中和出错的 Provider 不算，时间线可能仍能读。 */
export function unavailableProviderIds(entries: readonly { provider: string; enabled?: boolean; status?: string }[]): Set<string> {
  return new Set(entries.filter(entry => entry.enabled === false || entry.status === 'unavailable').map(entry => entry.provider));
}

/** 用本机守护进程连接实现采集器端口。 */
export function paseoSessionsPort(connection: Connection, hostId: () => Promise<string>): SessionsPort {
  const { paseo, client } = connection;
  type Models = NonNullable<Awaited<ReturnType<typeof paseo.providers.listModels>>['models']>;
  const catalogs = new Map<string, { expires: number; models: Promise<Models> }>();
  return {
    hostId,
    async unavailableProviders() {
      const { entries, compactSnapshot } = await client.getProvidersSnapshot();
      return unavailableProviderIds(compactSnapshot?.entries ?? entries);
    },
    async modelWindow(provider, model) {
      let cached = catalogs.get(provider);
      if (!cached || cached.expires <= Date.now()) {
        const models = deadline(paseo.providers.listModels(provider), 2_000).then(result => result.models ?? [], () => []);
        cached = { expires: Date.now() + PROVIDER_REFRESH_MS, models };
        catalogs.set(provider, cached);
      }
      const models = await cached.models;
      return (models.find(item => item.id === model) ?? models.find(item => item.aliases?.includes(model)))?.contextWindowMaxTokens;
    },
    async watchAgents(handlers) {
      const { subscription } = await paseo.agents.list({ subscribe: {}, includeBackground: false, filter: { includeArchived: false } });
      const unsubscribe = subscription.subscribe({
        snapshot: ({ entries }) => handlers.snapshot(entries.map(entry => toTrackedAgent(entry.agent as SnapshotLike))),
        update: message => {
          if (message.type !== 'agent_update') return;
          if (message.payload.kind === 'upsert') handlers.upsert(toTrackedAgent(message.payload.agent as SnapshotLike));
          else handlers.remove(message.payload.agentId);
        },
      });
      return async () => { unsubscribe(); await subscription.release().catch(() => {}); };
    },
    async fetchAgent(agentId) {
      const result = await client.fetchAgent(agentId);
      return result?.agent ? toTrackedAgent(result.agent as SnapshotLike) : null;
    },
    subscribeTimeline(agentId, handler) {
      const subscription = paseo.agents.ref(agentId).timeline.subscribe(event => handler(toTimelineEvent(event as never)));
      return { ready: subscription.ready, release: () => subscription.release() };
    },
    async fetchTimeline(agentId, options) {
      const page = await paseo.agents.ref(agentId).timeline.refetch({
        direction: options.direction,
        limit: options.limit,
        ...(options.cursor ? { cursor: options.cursor as never } : {}),
      });
      return {
        entries: page.entries.map(entry => ({ item: entry.item as unknown as TimelineItemLike, timestamp: entry.timestamp, ...(entry.turnId ? { turnId: entry.turnId } : {}) })),
        startCursor: page.startCursor ?? null,
        hasOlder: page.hasOlder,
      };
    },
  };
}

/**
 * 任务概览：本机会话事实采集。跟踪已登记需求关联的会话和最近活动的带 need 或 issue 标签的本机会话的时间线，提供主机间 RPC
 * `task-overview.session-facts`，并把本机服务挂到 `MainServices.taskOverviewSessions` 供需求登记模块调用。
 */
export const taskOverviewSessionsModule: Module<TaskOverviewSessionsSection> = {
  id: 'taskOverview.sessions',
  label: '任务概览：会话事实采集',
  defaultEnabled: true,
  backgroundHooks: ['agent.turn.after'],
  appliesTo: isMainInstance,
  config: { section: 'taskOverviewSessions', spec: { schema: TaskOverviewSessionsSectionSchema, fallback: TASK_OVERVIEW_SESSIONS_FALLBACK } },
  register(context) {
    const { server, services, config } = context;
    const main = mainOf(context);
    let collector: SessionFactsCollector | null = null;
    let stopped = false;
    const log = (line: string) => console.error(`[开发自动化] ${line}`);

    const ready = (async () => {
      const connection = await services.daemon.ready();
      if (stopped) throw new Error('插件已停止');
      const port = paseoSessionsPort(connection, async () => (await (await main.readyHosts()).selfHost()).id);
      const created = new SessionFactsCollector(port, { maxSubscriptions: config.maxSubscriptions, recentActivityMs: config.recentActivityDays * 24 * 60 * 60_000, log });
      collector = created;
      await created.start();
      // 启动期间插件已停止：清理函数可能在 collector 赋值前运行过，这里补停一次。
      if (stopped) { await created.stop(); throw new Error('插件已停止'); }
      return created;
    })();
    ready.catch(error => { if (!stopped) context.fail(error); });

    const service = {
      async facts(query: { agentIds?: readonly string[]; need?: string }) {
        return (await ready).facts(query);
      },
    };
    main.taskOverviewSessions = service;

    server.handle(taskOverviewSessionFacts, async input => {
      try {
        return await service.facts({ agentIds: input.agentIds, ...(input.need ? { need: input.need } : {}) });
      } catch (error) {
        throw new Error(`读取本机会话事实失败：${summarizeError(error)}`);
      }
    });

    const removeTurnHook = server.addHook('agent.turn.after', async ({ agent, turnId }) => {
      if (stopped || !collector) return;
      await collector.onTurnEnded(agent.id, turnId);
    });

    return async () => {
      stopped = true;
      removeTurnHook();
      if (main.taskOverviewSessions === service) main.taskOverviewSessions = null;
      await collector?.stop();
    };
  },
};
