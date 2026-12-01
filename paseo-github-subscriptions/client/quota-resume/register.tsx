import type { PluginClientContext } from '@getpaseo/plugin/client';
import { modulesStatus } from '../../shared/modules.ts';
import { QUOTA_LIMIT_TEXT, quotaRow } from '../../shared/claude-accounts.ts';
import { createQuotaPillPopover } from './pill-popover.tsx';
import { createQuotaPills } from './pills.ts';
import { createQuotaMessage } from './quota-message.tsx';
import { createQuotaWaitsStore } from './waits-store.ts';

export function transformQuotaText(text: string, phase: 'streaming' | 'complete', messageId?: string) {
  if (!QUOTA_LIMIT_TEXT.test(text)) return undefined;
  return {
    items: [{
      type: 'plugin' as const,
      kind: 'quota-resume',
      version: 1,
      data: { text, ...(messageId ? { messageId } : {}), phase },
    }],
  };
}

/**
 * 额度续期界面：
 * - 额度不足卡片：改写聊天里的额度用尽消息，显示自动继续状态和倒计时，带“额度恢复后自动继续”开关。
 *   Paseo 只采用第一个接手消息的插件，其他插件（如 better-paseo）先接手时卡片不显示。
 * - 输入框上方的额度标签：按服务端记录的额度等待状态注册，不依赖消息改写，点开是同一个开关。
 * 卡片和标签共用一份客户端状态（waits-store），任一处切换开关后另一处立即更新。
 * 只在服务端 usage.claudeAccounts 模块运行时注册；旧插件 claude-quota-resume 仍启用、模块拒绝启动时不注册，
 * 避免同一条消息出现两张卡片。重载瞬间若 modules.status 暂时不可达，按有限次数重试，避免静默丢注册。
 */
export function registerQuotaResume(
  client: PluginClientContext,
  options?: { retryDelayMs?: number; maxAttempts?: number; pollIntervalMs?: number },
): () => void {
  const retryDelayMs = options?.retryDelayMs ?? 3_000;
  const maxAttempts = options?.maxAttempts ?? 10;
  const removers: Array<() => void> = [];
  let disposed = false;
  let registered = false;
  let attempts = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const register = () => {
    if (disposed || registered) return;
    registered = true;
    const waits = createQuotaWaitsStore(client, { pollIntervalMs: options?.pollIntervalMs });
    removers.push(client.addTimelineTransformer({
      id: 'quota-resume',
      query: { itemType: 'assistant_message' },
      transform({ item, phase }) {
        return transformQuotaText(item.text, phase, item.messageId);
      },
    }));
    removers.push(client.addTimelineTransformer({
      id: 'quota-resume-error',
      query: { itemType: 'error' },
      transform({ item, phase }) {
        return transformQuotaText(item.message, phase);
      },
    }));
    removers.push(client.addTimelineTransformer({
      id: 'quota-resume-notification',
      query: { itemType: 'notification' },
      transform({ item, phase }) {
        return transformQuotaText(item.message, phase);
      },
    }));
    removers.push(client.addTimelineRenderer({ kind: 'quota-resume', version: 1, schema: quotaRow, Component: createQuotaMessage(waits) }));
    const pills = createQuotaPills(client, waits, createQuotaPillPopover(waits));
    removers.push(() => { pills.dispose(); waits.dispose(); });
    waits.start();
  };

  const probe = () => {
    if (disposed || registered) return;
    attempts += 1;
    void client.rpc(modulesStatus, {}).then(snapshot => {
      if (disposed || registered) return;
      if (snapshot.modules.some(module => module.id === 'usage.claudeAccounts' && module.state === 'running')) {
        register();
      }
    }).catch(() => {
      if (disposed || registered || attempts >= maxAttempts) return;
      timer = setTimeout(() => {
        timer = null;
        probe();
      }, retryDelayMs);
    });
  };

  probe();
  return () => {
    disposed = true;
    if (timer) { clearTimeout(timer); timer = null; }
    for (const remove of removers.splice(0)) remove();
  };
}
