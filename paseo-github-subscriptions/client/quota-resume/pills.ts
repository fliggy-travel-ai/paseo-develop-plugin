import type { PluginButtonContentProps, PluginButtonRegistration, PluginClientContext } from '@getpaseo/plugin/client';
import type { ComponentType } from 'react';
import { quotaPillLabel } from './format.ts';
import type { QuotaWaitsStore } from './waits-store.ts';

export const QUOTA_PILL_ID = 'quota-resume';
const RETRY_AFTER_MS = 30_000;

interface Pill {
  registration: PluginButtonRegistration;
  label: string;
}

/**
 * 输入框上方的额度标签：会话在等额度时显示，点开是「额度恢复后自动继续」开关。
 * 不依赖消息改写，其他插件接走额度用尽消息时仍然显示。会话已继续、额度已恢复或插件清理时移除。
 * 倒计时精确到分钟，每次轮询（15 秒）按当前时间重算标签文字。
 */
export function createQuotaPills(
  client: Pick<PluginClientContext, 'addComposerPill' | 'paseo'>,
  store: QuotaWaitsStore,
  Content: ComponentType<PluginButtonContentProps>,
  options?: { now?: () => number },
) {
  const now = options?.now ?? Date.now;
  const pills = new Map<string, Pill>();
  // 以下两个表只保存在等额度的会话，会话离开等待或标签移除时一起删除。
  const workspaces = new Map<string, string>();
  const resolving = new Set<string>();
  const retryAt = new Map<string, number>();
  let disposed = false;

  const add = (agentId: string, workspaceId: string, label: string) => {
    if (disposed || pills.has(agentId)) return;
    try {
      const registration = client.addComposerPill({
        id: QUOTA_PILL_ID,
        workspaceId,
        agentId,
        button: { title: 'Claude 额度自动继续', icon: 'Hourglass', label, behavior: { kind: 'popover', Content } },
      });
      pills.set(agentId, { registration, label });
    } catch (error) {
      console.error('额度标签注册失败', error);
    }
  };

  const resolveWorkspace = async (agentId: string) => {
    if (resolving.has(agentId) || (retryAt.get(agentId) ?? 0) > now()) return;
    resolving.add(agentId);
    try {
      const handle = client.paseo.agents.ref(agentId);
      await handle.refresh();
      if (handle.workspaceId) workspaces.set(agentId, handle.workspaceId);
      else retryAt.set(agentId, now() + RETRY_AFTER_MS);
    } catch {
      retryAt.set(agentId, now() + RETRY_AFTER_MS);
    } finally {
      resolving.delete(agentId);
    }
    if (!disposed) sync();
  };

  function sync() {
    if (disposed) return;
    const { waits } = store.getState();
    for (const [agentId, pill] of [...pills]) {
      if (waits.has(agentId)) continue;
      pill.registration.remove();
      pills.delete(agentId);
    }
    for (const agentId of new Set([...workspaces.keys(), ...retryAt.keys()])) {
      if (waits.has(agentId)) continue;
      workspaces.delete(agentId);
      retryAt.delete(agentId);
    }
    const at = now();
    for (const [agentId, wait] of waits) {
      const label = quotaPillLabel(wait, at);
      const pill = pills.get(agentId);
      if (pill) {
        if (label !== pill.label) {
          pill.registration.update({ label });
          pill.label = label;
        }
        continue;
      }
      const workspaceId = workspaces.get(agentId);
      if (workspaceId) add(agentId, workspaceId, label);
      else void resolveWorkspace(agentId);
    }
  }

  const stop = store.subscribe(sync);
  sync();

  return {
    /** 内部表的条目数，供测试核对没有残留。 */
    tracked: () => ({ pills: pills.size, workspaces: workspaces.size, retryAt: retryAt.size }),
    dispose() {
      disposed = true;
      stop();
      for (const pill of pills.values()) pill.registration.remove();
      pills.clear();
      workspaces.clear();
      retryAt.clear();
    },
  };
}
