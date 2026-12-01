import type { PluginButtonIcon, PluginButtonRegistration, PluginClientContext } from '@getpaseo/plugin/client';
import { TASK_OVERVIEW_PANEL_ID } from '../../shared/task-overview.ts';
import { headerLabel } from './defaulter.ts';
import type { TaskOverviewStore } from './store.ts';

const BUTTON_ID = 'task-overview';

type Client = Pick<PluginClientContext, 'addHeaderButton' | 'openPanel'>;

/** 标题栏按钮的注册和移除（不含图标组件，便于单元测试）。返回清理函数。 */
export function syncHeaderButtons(client: Client, store: Pick<TaskOverviewStore, 'getState' | 'subscribe' | 'retain'>, TaskOverviewButtonIcon: PluginButtonIcon): () => void {
  const watched = new Map<string, { release: () => void; button: { registration: PluginButtonRegistration; label: string } | null }>();
  let disposed = false;

  /**
   * 主会话工作区一直保持视图订阅，按钮跟着视图状态注册或移除：
   * 服务端返回 `no-main` 时移除按钮；之后变成 `not-registered` 或 `ok`（补了标签、置顶或登记了需求）时重新注册。
   * 第一份视图到达前不注册，避免按钮先出现再消失。只有 `ok` 时显示数字。
   */
  const sync = () => {
    if (disposed) return;
    const { mains, views } = store.getState();
    if (!mains) return;
    for (const [workspaceId, entry] of [...watched]) {
      if (mains.has(workspaceId)) continue;
      entry.button?.registration.remove();
      entry.release();
      watched.delete(workspaceId);
    }
    for (const workspaceId of mains.keys()) {
      let entry = watched.get(workspaceId);
      if (!entry) {
        entry = { release: store.retain(workspaceId), button: null };
        watched.set(workspaceId, entry);
      }
      const view = views.get(workspaceId)?.view ?? null;
      if (!view || view.status === 'no-main') {
        entry.button?.registration.remove();
        entry.button = null;
        continue;
      }
      const label = headerLabel(view.status === 'ok' ? view.attention.badge : 0);
      if (entry.button) {
        if (entry.button.label !== label) {
          entry.button.registration.update({ label });
          entry.button.label = label;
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
        entry.button = { registration, label };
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
    for (const entry of watched.values()) {
      entry.button?.registration.remove();
      entry.release();
    }
    watched.clear();
  };
}
