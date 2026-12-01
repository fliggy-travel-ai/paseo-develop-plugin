import type { PluginButtonIconProps, PluginClientContext } from '@getpaseo/plugin/client';
import { Icon } from '@getpaseo/plugin/client/ui';
import { useEffect, useSyncExternalStore } from 'react';
import { createExplorerDefaulter } from './defaulter.ts';
import { syncHeaderButtons } from './header-buttons.ts';
import type { TaskOverviewStore } from './store.ts';

export { headerLabel } from './defaulter.ts';

type Client = Pick<PluginClientContext, 'addHeaderButton' | 'openPanel'>;

export const TASK_OVERVIEW_ICON = 'Network';

/** 只为主会话工作区注册标题栏按钮。数字是「需要你」和「在等你」的数量。 */
export function registerTaskOverviewHeader(client: Client, store: TaskOverviewStore, options: { deviceKey?: () => string | null } = {}): () => void {
  if (typeof client.addHeaderButton !== 'function') return () => {};
  const defaulter = createExplorerDefaulter(client, store, options.deviceKey);

  function TaskOverviewButtonIcon({ workspaceId, layout, size, color }: PluginButtonIconProps) {
    const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
    const view = state.views.get(workspaceId)?.view ?? null;
    const registered = view?.status === 'ok' && view.need !== null;
    useEffect(() => {
      // 图标只在当前显示的工作区头部挂载，这时打开面板不会切换页面。
      void defaulter.maybeOpen({ workspaceId, compact: layout.compact, registered });
    }, [workspaceId, layout.compact, registered]);
    return <Icon name={TASK_OVERVIEW_ICON} size={size} color={color} />;
  }

  return syncHeaderButtons(client, store, TaskOverviewButtonIcon);
}
