import type { PluginClientContext } from '@getpaseo/plugin/client';
import { TASK_OVERVIEW_PANEL_ID } from '../../shared/task-overview.ts';
import { readDeviceKey } from '../web.ts';
import type { TaskOverviewStore } from './store.ts';

export function headerLabel(badge: number): string {
  return badge > 0 ? `任务概览 · ${badge}` : '任务概览';
}

/**
 * 一次性默认选中（细化文档第 1.1 节）：桌面版、主会话工作区、已登记需求、本客户端和服务端都没记录过时，
 * 打开一次右侧栏「任务概览」。服务端 `mark-explorer-default` 同时检查和写入标志，返回 already 时不打开。
 * 读不到设备键、服务端不可用时不打开，不按默认值继续。
 */
export function createExplorerDefaulter(client: Pick<PluginClientContext, 'openPanel'>, store: Pick<TaskOverviewStore, 'markExplorerDefault'>, deviceKey: () => string | null = readDeviceKey) {
  const handled = new Set<string>();
  return {
    handled,
    async maybeOpen(input: { workspaceId: string; compact: boolean; registered: boolean }): Promise<boolean> {
      if (input.compact || !input.registered || handled.has(input.workspaceId)) return false;
      handled.add(input.workspaceId);
      const key = deviceKey();
      if (!key) return false;
      try {
        const already = await store.markExplorerDefault(input.workspaceId, key);
        if (already) return false;
        client.openPanel(TASK_OVERVIEW_PANEL_ID, { workspaceId: input.workspaceId, location: 'explorer' });
        return true;
      } catch (error) {
        console.warn('任务概览默认选中未执行', error instanceof Error ? error.message : String(error));
        return false;
      }
    },
  };
}
