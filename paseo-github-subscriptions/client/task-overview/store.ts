import type { PluginClientContext } from '@getpaseo/plugin/client';
import {
  taskOverviewMarkExplorerDefault,
  taskOverviewRequestLink,
  taskOverviewView,
  taskOverviewWatch,
  type TaskOverviewView,
} from '../../shared/task-overview.ts';

/**
 * 任务概览的客户端共用 store。
 *
 * - 主会话工作区：定时读本主机的会话清单，找出带 `role=main` 且有 `need` 或 `issue` 标签的未归档会话所在的工作区。
 *   标题栏按钮只为这些工作区注册。
 * - 视图：按工作区引用计数订阅 `task-overview.watch`。面板和标题栏按钮共用同一个订阅。
 *   订阅开始时服务端先推一份完整视图，之后推变化，界面不轮询。
 *   只有宿主没有订阅接口时（夹具预览、守护进程联调），才改为定时调用 `task-overview.view`。
 */

export const MAINS_POLL_MS = 15_000;
export const VIEW_POLL_MS = 5_000;
export const RESUBSCRIBE_MS = 15_000;

export interface MainWorkspace {
  workspaceId: string;
  agentId: string;
  need: string;
}

export interface ViewEntry {
  view: TaskOverviewView | null;
  error: string | null;
}

export interface TaskOverviewState {
  /** 主会话工作区；第一次读取完成前为 null。 */
  mains: ReadonlyMap<string, MainWorkspace> | null;
  mainsError: string | null;
  views: ReadonlyMap<string, ViewEntry>;
}

export interface TaskOverviewStore {
  getState(): TaskOverviewState;
  subscribe(listener: () => void): () => void;
  /** 开始订阅这个工作区的视图，返回释放函数。 */
  retain(workspaceId: string): () => void;
  refreshMains(): Promise<void>;
  markExplorerDefault(workspaceId: string, deviceKey: string): Promise<boolean>;
  requestLink(workspaceId: string, agentId: string, ticket?: string): Promise<{ sent: boolean; reason: string | null }>;
  start(): void;
  dispose(): void;
}

type Client = Pick<PluginClientContext, 'rpc' | 'paseo'> & { subscribe?: PluginClientContext['subscribe'] };

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface AgentEntryLike {
  agent: { id: string; workspaceId?: string | null; archivedAt?: string | null; labels?: Record<string, string> | null };
}

/** 从会话清单找主会话工作区。同一工作区有多个主会话时取第一个。 */
export function mainWorkspacesOf(entries: readonly AgentEntryLike[]): Map<string, MainWorkspace> {
  const result = new Map<string, MainWorkspace>();
  for (const { agent } of entries) {
    const labels = agent.labels ?? {};
    if (agent.archivedAt || labels.role !== 'main' || !agent.workspaceId) continue;
    const need = labels.need?.trim() || labels.issue?.trim() || '';
    if (!need || result.has(agent.workspaceId)) continue;
    result.set(agent.workspaceId, { workspaceId: agent.workspaceId, agentId: agent.id, need });
  }
  return result;
}

export function createTaskOverviewStore(client: Client, options: { mainsPollMs?: number; viewPollMs?: number } = {}): TaskOverviewStore {
  const listeners = new Set<() => void>();
  let state: TaskOverviewState = { mains: null, mainsError: null, views: new Map() };
  const holders = new Map<string, { count: number; stop: () => void }>();
  let mainsTimer: ReturnType<typeof setInterval> | null = null;
  let mainsInflight: Promise<void> | null = null;
  let disposed = false;

  const emit = (patch: Partial<TaskOverviewState>) => {
    if (disposed) return;
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener();
  };

  const setView = (workspaceId: string, entry: ViewEntry) => {
    const current = state.views.get(workspaceId);
    if (current && current.error === entry.error && JSON.stringify(current.view) === JSON.stringify(entry.view)) return;
    const views = new Map(state.views);
    views.set(workspaceId, entry);
    emit({ views });
  };

  const dropView = (workspaceId: string) => {
    if (!state.views.has(workspaceId)) return;
    const views = new Map(state.views);
    views.delete(workspaceId);
    emit({ views });
  };

  const refreshMains = () => {
    mainsInflight ??= (async () => {
      try {
        const entries: AgentEntryLike[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 20; page++) {
          const result = await client.paseo.agents.list({ filter: { labels: { role: 'main' }, includeArchived: false }, page: { limit: 100, cursor }, timeout: 5000 });
          entries.push(...(result.entries as unknown as AgentEntryLike[]));
          if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor || result.pageInfo.nextCursor === cursor) break;
          cursor = result.pageInfo.nextCursor;
        }
        const next = mainWorkspacesOf(entries);
        const same = state.mains && state.mains.size === next.size && [...next].every(([id, main]) => {
          const old = state.mains!.get(id);
          return old && old.agentId === main.agentId && old.need === main.need;
        });
        if (!same || state.mainsError) emit({ mains: same ? state.mains : next, mainsError: null });
      } catch (error) {
        emit({ mainsError: `读不到主会话清单：${message(error)}` });
      } finally {
        mainsInflight = null;
      }
    })();
    return mainsInflight;
  };

  const watchWithPolling = (workspaceId: string) => {
    let stopped = false;
    const poll = async () => {
      try {
        const view = await client.rpc(taskOverviewView, { workspaceId });
        if (!stopped) setView(workspaceId, { view, error: null });
      } catch (error) {
        if (!stopped) setView(workspaceId, { view: state.views.get(workspaceId)?.view ?? null, error: message(error) });
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), options.viewPollMs ?? VIEW_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  };

  const watchWithSubscription = (workspaceId: string, subscribe: PluginClientContext['subscribe']) => {
    let stopped = false;
    let handle: ReturnType<PluginClientContext['subscribe']> | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const fail = (error: unknown) => {
      if (stopped) return;
      setView(workspaceId, { view: state.views.get(workspaceId)?.view ?? null, error: message(error) });
      retry ??= setTimeout(() => {
        retry = null;
        open();
      }, RESUBSCRIBE_MS);
    };
    const open = () => {
      if (stopped) return;
      try {
        handle = subscribe(taskOverviewWatch, { workspaceId }, event => {
          if (!stopped) setView(workspaceId, { view: event.view, error: null });
        }, {
          onClosed: closed => fail(closed.error ?? new Error('订阅已关闭')),
        });
        handle.ready.catch(fail);
      } catch (error) {
        fail(error);
      }
    };
    open();
    return () => {
      stopped = true;
      if (retry) clearTimeout(retry);
      handle?.();
    };
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    retain(workspaceId) {
      if (disposed) return () => {};
      const holder = holders.get(workspaceId);
      if (holder) holder.count += 1;
      else {
        const stop = typeof client.subscribe === 'function'
          ? watchWithSubscription(workspaceId, client.subscribe.bind(client))
          : watchWithPolling(workspaceId);
        holders.set(workspaceId, { count: 1, stop });
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const current = holders.get(workspaceId);
        if (!current) return;
        current.count -= 1;
        if (current.count > 0) return;
        holders.delete(workspaceId);
        current.stop();
        dropView(workspaceId);
      };
    },
    refreshMains,
    async markExplorerDefault(workspaceId, deviceKey) {
      const result = await client.rpc(taskOverviewMarkExplorerDefault, { workspaceId, deviceKey });
      return result.already;
    },
    requestLink(workspaceId, agentId, ticket) {
      return client.rpc(taskOverviewRequestLink, { workspaceId, agentId, ...(ticket ? { ticket } : {}) });
    },
    start() {
      if (disposed || mainsTimer) return;
      void refreshMains();
      mainsTimer = setInterval(() => void refreshMains(), options.mainsPollMs ?? MAINS_POLL_MS);
    },
    dispose() {
      disposed = true;
      if (mainsTimer) clearInterval(mainsTimer);
      mainsTimer = null;
      for (const holder of holders.values()) holder.stop();
      holders.clear();
      listeners.clear();
    },
  };
}
