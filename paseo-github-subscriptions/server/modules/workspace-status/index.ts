import type { DaemonClient } from '@getpaseo/client/internal/daemon-client';
import {
  summarizeWorkspaceStatuses,
  workspaceStatusSnapshot,
  type WorkspaceStatusAgent,
  type WorkspaceStatusSchedule,
  type WorkspaceStatusSnapshot,
} from '../../../shared/workspace-status.ts';
import type { PresenceHosts } from '../../presence-port.ts';
import { isMainInstance, mainOf, type Module } from '../types.ts';

const LOCAL_CACHE_TTL_MS = 5_000;
const REMOTE_CACHE_TTL_MS = 15_000;
const REMOTE_TIMEOUT_MS = 5_000;

interface RemoteHostCache {
  at: number;
  agents: WorkspaceStatusAgent[];
  schedules: WorkspaceStatusSchedule[];
}

export interface WorkspaceStatusPort {
  collect(): Promise<{
    selfHostId: string;
    agents: WorkspaceStatusAgent[];
    schedules: WorkspaceStatusSchedule[];
    partialHosts: string[];
  }>;
}

async function listAllAgents(client: DaemonClient, hostId: string, timeout: number): Promise<WorkspaceStatusAgent[]> {
  const agents: WorkspaceStatusAgent[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 100; page += 1) {
    const result = await client.fetchAgents({
      filter: { includeArchived: false },
      page: { limit: 100, cursor },
      timeout,
    });
    for (const entry of result.entries) {
      agents.push({
        id: entry.agent.id,
        hostId,
        workspaceId: entry.agent.workspaceId,
        status: entry.agent.status,
        activeTurn: entry.agent.activeTurn,
        archivedAt: entry.agent.archivedAt,
        internal: entry.agent.internal,
        backgroundWork: entry.agent.backgroundWork,
        labels: entry.agent.labels,
      });
    }
    if (!result.pageInfo.hasMore) break;
    if (!result.pageInfo.nextCursor || result.pageInfo.nextCursor === cursor) break;
    cursor = result.pageInfo.nextCursor;
  }
  return agents;
}

export function createWorkspaceStatusPort(
  origin: DaemonClient,
  hosts: PresenceHosts,
  options: { now?: () => number; remoteCacheTtlMs?: number; remoteTimeoutMs?: number } = {},
): WorkspaceStatusPort {
  const now = options.now ?? Date.now;
  const remoteCacheTtlMs = options.remoteCacheTtlMs ?? REMOTE_CACHE_TTL_MS;
  const remoteTimeoutMs = options.remoteTimeoutMs ?? REMOTE_TIMEOUT_MS;
  const remoteCache = new Map<string, RemoteHostCache>();

  return {
    async collect() {
      const directory = await origin.listHosts();
      const selfHostId = directory.self.serverId;
      const [localAgents, scheduleResult] = await Promise.all([
        listAllAgents(origin, selfHostId, 15_000),
        origin.scheduleList(),
      ]);

      const enabledRemotes = directory.hosts.filter(
        host => host.enabled && host.serverId && host.serverId !== selfHostId,
      );
      const agents: WorkspaceStatusAgent[] = [...localAgents];
      const schedules: WorkspaceStatusSchedule[] = scheduleResult.schedules.map(schedule => ({
        ...schedule,
        hostId: selfHostId,
      }));
      const partialHosts: string[] = [];

      await Promise.all(
        enabledRemotes.map(async host => {
          const remoteId = host.serverId!;
          const cached = remoteCache.get(remoteId);
          if (cached && now() - cached.at < remoteCacheTtlMs) {
            agents.push(...cached.agents);
            schedules.push(...cached.schedules);
            return;
          }
          try {
            const fetched = await hosts.withHost(remoteId, async client => {
              const [remoteAgents, remoteSchedules] = await Promise.all([
                listAllAgents(client, remoteId, remoteTimeoutMs),
                client.scheduleList().then(res => res.schedules).catch(() => []),
              ]);
              return {
                agents: remoteAgents,
                schedules: remoteSchedules.map(schedule => ({ ...schedule, hostId: remoteId })),
              };
            });
            remoteCache.set(remoteId, { at: now(), agents: fetched.agents, schedules: fetched.schedules });
            agents.push(...fetched.agents);
            schedules.push(...fetched.schedules);
          } catch {
            if (cached) {
              agents.push(...cached.agents);
              schedules.push(...cached.schedules);
            }
            partialHosts.push(host.label || remoteId);
          }
        }),
      );

      return {
        selfHostId,
        agents,
        schedules,
        partialHosts,
      };
    },
  };
}

export function createWorkspaceStatusService(
  getPort: () => Promise<WorkspaceStatusPort>,
  options: { now?: () => number; cacheTtlMs?: number } = {},
) {
  const now = options.now ?? Date.now;
  const cacheTtlMs = options.cacheTtlMs ?? LOCAL_CACHE_TTL_MS;
  let stopped = false;
  let cached: { at: number; snapshot: WorkspaceStatusSnapshot } | null = null;
  let inflight: Promise<WorkspaceStatusSnapshot> | null = null;

  const snapshot = async (): Promise<WorkspaceStatusSnapshot> => {
    if (stopped) {
      return { workspaces: {}, updatedAt: new Date(now()).toISOString(), partialHosts: [] };
    }
    if (cached && now() - cached.at < cacheTtlMs) return cached.snapshot;
    if (inflight) return inflight;
    inflight = (async () => {
      const port = await getPort();
      const collected = await port.collect();
      const timestamp = now();
      const result: WorkspaceStatusSnapshot = {
        workspaces: summarizeWorkspaceStatuses({
          selfHostId: collected.selfHostId,
          agents: collected.agents,
          schedules: collected.schedules,
          nowMs: timestamp,
          includeAllHosts: true,
        }),
        updatedAt: new Date(timestamp).toISOString(),
        partialHosts: collected.partialHosts,
      };
      if (!stopped) cached = { at: timestamp, snapshot: result };
      return result;
    })().finally(() => {
      inflight = null;
    });
    return inflight;
  };

  return {
    snapshot,
    stop() {
      stopped = true;
      cached = null;
    },
  };
}

/** 侧栏工作区状态徽标：供原生侧栏「显示」菜单展示运行中子会话数、心跳数与后台任务数。 */
export const workspaceStatusModule: Module = {
  id: 'workspace.status',
  label: '侧栏工作区状态',
  defaultEnabled: true,
  appliesTo: isMainInstance,
  register(context) {
    const main = mainOf(context);
    let portPromise: Promise<WorkspaceStatusPort> | null = null;
    const service = createWorkspaceStatusService(() => {
      portPromise ??= Promise.all([context.services.daemon.ready(), main.readyHosts()]).then(
        ([connection, hosts]) => createWorkspaceStatusPort(connection.client, hosts),
      ).catch(error => {
        portPromise = null;
        throw error;
      });
      return portPromise;
    });
    context.server.handle(workspaceStatusSnapshot, () => service.snapshot());
    return () => {
      service.stop();
      portPromise = null;
    };
  },
};
