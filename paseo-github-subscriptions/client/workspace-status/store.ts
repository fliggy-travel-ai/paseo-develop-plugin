import type { PluginClientContext } from '@getpaseo/plugin/client';
import {
  workspaceStatusSnapshot,
  type WorkspaceRowStatus,
  type WorkspaceStatusSnapshot,
} from '../../shared/workspace-status.ts';

const POLL_INTERVAL_MS = 10_000;

export interface WorkspaceStatusStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): WorkspaceStatusSnapshot | null;
  getRow(workspaceId: string): WorkspaceRowStatus | null;
  refresh(): Promise<void>;
  dispose(): void;
}

export function createWorkspaceStatusStore(
  client: Pick<PluginClientContext, 'rpc'>,
  options: { pollIntervalMs?: number } = {},
): WorkspaceStatusStore {
  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  const listeners = new Set<() => void>();
  let snapshot: WorkspaceStatusSnapshot | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let inflight: Promise<void> | null = null;
  let disposed = false;

  const notify = () => {
    for (const listener of [...listeners]) listener();
  };

  const refresh = (): Promise<void> => {
    if (disposed) return Promise.resolve();
    if (inflight) return inflight;
    inflight = client
      .rpc(workspaceStatusSnapshot, {})
      .then(next => {
        if (disposed) return;
        snapshot = next;
        notify();
      })
      .catch(() => {})
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };

  const ensurePolling = () => {
    if (disposed || timer || listeners.size === 0) return;
    void refresh();
    timer = setInterval(() => void refresh(), pollIntervalMs);
  };

  const stopPolling = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  return {
    subscribe(listener) {
      if (disposed) return () => {};
      listeners.add(listener);
      ensurePolling();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) stopPolling();
      };
    },
    getSnapshot: () => snapshot,
    getRow: workspaceId => snapshot?.workspaces[workspaceId] ?? null,
    refresh,
    dispose() {
      disposed = true;
      stopPolling();
      listeners.clear();
    },
  };
}
