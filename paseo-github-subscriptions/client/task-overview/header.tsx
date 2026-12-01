import type { PluginButtonIconProps, PluginButtonRegistration, PluginClientContext } from '@getpaseo/plugin/client';
import { Icon } from '@getpaseo/plugin/client/ui';
import { useEffect, useSyncExternalStore } from 'react';
import { TASK_OVERVIEW_PANEL_ID } from '../../shared/task-overview.ts';
import { createExplorerDefaulter, headerLabel } from './defaulter.ts';
import type { TaskOverviewStore } from './store.ts';

export { headerLabel } from './defaulter.ts';

type Client = Pick<PluginClientContext, 'addHeaderButton' | 'openPanel'>;

export const TASK_OVERVIEW_ICON = 'Network';
const BUTTON_ID = 'task-overview';

/** 只为主会话工作区注册标题栏按钮。数字是「需要你」和「在等你」的数量。 */
export function registerTaskOverviewHeader(client: Client, store: TaskOverviewStore, options: { deviceKey?: () => string | null } = {}): () => void {
  if (typeof client.addHeaderButton !== 'function') return () => {};
  const defaulter = createExplorerDefaulter(client, store, options.deviceKey);
  const buttons = new Map<string, { registration: PluginButtonRegistration; label: string; release: () => void }>();
  /** 服务端说“没有主会话”的工作区 → 当时的主会话编号。主会话换了才重新注册，避免反复注册和移除。 */
  const rejected = new Map<string, string>();
  let disposed = false;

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

  const sync = () => {
    if (disposed) return;
    const { mains, views } = store.getState();
    if (!mains) return;
    for (const [workspaceId, agentId] of [...rejected]) if (mains.get(workspaceId)?.agentId !== agentId) rejected.delete(workspaceId);
    for (const [workspaceId, button] of [...buttons]) {
      const notMain = views.get(workspaceId)?.view?.status === 'no-main';
      if (notMain) rejected.set(workspaceId, mains.get(workspaceId)?.agentId ?? '');
      if (mains.has(workspaceId) && !notMain) continue;
      button.registration.remove();
      button.release();
      buttons.delete(workspaceId);
    }
    for (const workspaceId of mains.keys()) {
      if (rejected.has(workspaceId)) continue;
      const view = views.get(workspaceId)?.view ?? null;
      const label = headerLabel(view?.attention.badge ?? 0);
      const existing = buttons.get(workspaceId);
      if (existing) {
        if (existing.label !== label) {
          existing.registration.update({ label });
          existing.label = label;
        }
        continue;
      }
      try {
        const registration = client.addHeaderButton({
          id: BUTTON_ID,
          workspaceId,
          button: {
            title: '任务概览',
            icon: TaskOverviewButtonIcon,
            label,
            behavior: { kind: 'action', onPress: () => client.openPanel(TASK_OVERVIEW_PANEL_ID, { workspaceId, location: 'explorer' }) },
          },
        });
        buttons.set(workspaceId, { registration, label, release: store.retain(workspaceId) });
      } catch (error) {
        console.error('任务概览标题栏按钮注册失败', error instanceof Error ? error.message : String(error));
      }
    }
  };

  const stop = store.subscribe(sync);
  sync();
  return () => {
    disposed = true;
    stop();
    for (const button of buttons.values()) {
      button.registration.remove();
      button.release();
    }
    buttons.clear();
  };
}
