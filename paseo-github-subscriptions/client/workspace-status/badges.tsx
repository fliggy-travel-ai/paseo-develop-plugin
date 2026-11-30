import type { PluginClientContext, PluginWorkspaceRowBadgeItemProps } from '@getpaseo/plugin/client';
import { WorkspaceRowBadge } from '@getpaseo/plugin/client/ui';
import { useSyncExternalStore } from 'react';
import type { WorkspaceRowStatus } from '../../shared/workspace-status.ts';
import type { WorkspaceStatusStore } from './store.ts';

function useWorkspaceRowStatus(store: WorkspaceStatusStore, workspaceId: string): WorkspaceRowStatus | null {
  useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return store.getRow(workspaceId);
}

/**
 * 向 Paseo 原生侧栏的「显示」菜单注册三项工作区状态徽标：
 * - 运行中子会话（含跨主机子孙会话）
 * - 心跳（活跃代理心跳数）
 * - 后台任务（运行中或挂起的后台任务数）
 */
export function registerWorkspaceRowBadges(client: PluginClientContext, store: WorkspaceStatusStore): () => void {
  if (typeof client.addWorkspaceRowBadgeItem !== 'function') return () => {};

  function RunningChildrenBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
    const row = useWorkspaceRowStatus(store, workspaceId);
    if (!row || row.runningChildren <= 0) return null;
    return (
      <WorkspaceRowBadge
        icon="Bot"
        label={String(row.runningChildren)}
        tone="info"
        accessibilityLabel={`${row.runningChildren} 个子会话运行中`}
      />
    );
  }

  function HeartbeatsBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
    const row = useWorkspaceRowStatus(store, workspaceId);
    if (!row || row.heartbeats <= 0) return null;
    return (
      <WorkspaceRowBadge
        icon="HeartPulse"
        label={String(row.heartbeats)}
        tone="muted"
        accessibilityLabel={`${row.heartbeats} 个活跃心跳`}
      />
    );
  }

  function BackgroundWorkBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
    const row = useWorkspaceRowStatus(store, workspaceId);
    if (!row) return null;
    if (row.backgroundRunning > 0) {
      return (
        <WorkspaceRowBadge
          icon="Layers"
          label={String(row.backgroundRunning)}
          tone="info"
          accessibilityLabel={`${row.backgroundRunning} 个后台任务运行中`}
        />
      );
    }
    if (row.backgroundTotal > 0) {
      return (
        <WorkspaceRowBadge
          icon="Layers"
          label={String(row.backgroundTotal)}
          tone="muted"
          accessibilityLabel={`${row.backgroundTotal} 个后台任务`}
        />
      );
    }
    return null;
  }

  const removers = [
    client.addWorkspaceRowBadgeItem({
      id: 'running-children',
      title: '运行中子会话',
      icon: 'Bot',
      Component: RunningChildrenBadge,
    }),
    client.addWorkspaceRowBadgeItem({
      id: 'heartbeats',
      title: '心跳',
      icon: 'HeartPulse',
      Component: HeartbeatsBadge,
    }),
    client.addWorkspaceRowBadgeItem({
      id: 'background-work',
      title: '后台任务',
      icon: 'Layers',
      Component: BackgroundWorkBadge,
    }),
  ];

  return () => {
    for (const remove of removers) remove();
  };
}
