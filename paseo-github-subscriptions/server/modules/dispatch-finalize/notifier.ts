import { measureTask } from '../../core/call-timing.ts';
import { join } from 'node:path';
import type { SharedDaemon } from '../../core/daemon.ts';
import type { LoadedMachineConfig } from '../../core/machine-config.ts';
import { AgentChannelError, channelOpener, createAgentChannel, type AgentChannelHost } from '../answer-escalation/agent-channel.ts';
import type { EscalationTargetAlerts } from '../answer-escalation/target-alerts.ts';
import type { EscalationSection } from '../answer-escalation/config.ts';
import { prefilter } from '../answer-escalation/prefilter.ts';
import { credentialFingerprint, postNotice, webhookCredentials, webhookPayload, type WebhookCredentials } from '../answer-escalation/webhook.ts';
import { DeliveryHealth, deliveryFailureOf } from '../answer-escalation/delivery-health.ts';
import { createAuditWriter } from '../../notify/audit.ts';
import { Engine } from '../../notify/engine.ts';
import { loadState, saveState } from '../../notify/store.ts';
import type { EventName } from '../../notify/protocol.ts';

export function pruneAutomationSeen(seen: Record<string, number>, now: number) {
  let changed = false;
  for (const [key, at] of Object.entries(seen)) {
    if ((key.startsWith('capacity:') || key.startsWith('lb_exception:') || key.startsWith('main_migrated:') || key.startsWith('main_migration_planned:') || key.startsWith('main_switch_queued:') || key.startsWith('main_switch_cancelled:') || key.startsWith('main_provider_switched:')) && now - at >= 24 * 3600_000) { delete seen[key]; changed = true; }
  }
  return changed;
}

/**
 * 独立持久队列，沿用升级通知的投递通道和预筛配置：escalation.channel 为 paseo-agent 时排队发给幕僚长会话，
 * 否则 POST 到 escalation.webhook。幕僚长通道发送报错时结果未知，不重发（审计记 delivery-unknown）。
 * 容量事件约每 9 分钟一条、负载较大，幕僚长派发前用 capacity.snapshot 实时查：幕僚长通道下只记录，不发送。
 * 送达后审计写 delivered。不受升级通知页面开关控制（与改动前一致）。
 * 连续投递失败计数：幕僚长通道发送报错（包括结果未知）、webhook 读不到凭据、请求失败都算一次失败；送达后清零。
 * 达到阈值后 alert() 返回告警文案，由所属模块通过 modules.status 显示在控制台。预筛跳过和容量事件只记录，不计数。
 */
export async function createNotifier(machine: LoadedMachineConfig, directory: string, options: { daemon?: Pick<SharedDaemon, 'ready'>; open?: (serverId: string | undefined) => Promise<AgentChannelHost>; subject?: string; targetAlerts?: EscalationTargetAlerts; log?: (line: string) => void } = {}) {
  const section = machine.section<EscalationSection>('escalation');
  if (!section.ok) throw Error(section.error);
  const path = join(directory, 'notification-state.json');
  const writeAudit = createAuditWriter(join(directory, 'notification-events.jsonl'));
  const audit = (entry: Record<string, unknown>) => writeAudit({ phase: entry.phase, event: (entry.notice as { event?: string } | undefined)?.event ?? entry.event, ...(entry.reason ? { reason: entry.reason } : {}) });
  const state = await loadState(path);
  const abort = new AbortController();
  const open = options.open ?? (options.daemon ? channelOpener(() => options.daemon!.ready(), abort.signal) : null);
  if (section.value.channel === 'paseo-agent' && !open) throw Error('升级通知通道为 paseo-agent，但没有守护进程连接');
  const agentChannel = section.value.channel === 'paseo-agent' ? createAgentChannel({ target: section.value.target, targetAlerts: options.targetAlerts, open: open! }) : null;
  const health = new DeliveryHealth(options.log ?? (line => console.error(`[开发自动化] ${line}`)), undefined, options.subject ?? '通知');
  // 插件停止打断的请求不算投递失败。
  const failed = (fingerprint: string, error: unknown) => {
    const failure = deliveryFailureOf(error);
    if (!abort.signal.aborted) health.failed(fingerprint, failure);
    return failure;
  };
  const engine = new Engine({ hostId: machine.machine ?? 'local', machine: machine.machine ?? 'local', delivery: 'live', mains: [], children: {}, coalesceWindowSeconds: 0 }, state, s => saveState(path, s), async notice => {
    if (agentChannel && notice.event === 'capacity') throw Object.assign(Error('容量事件不发给幕僚长会话，仅记录'), { suppressed: true });
    // 宿主告警需要核对协议，由版本巡检去重。
    if (notice.event !== 'host_compatibility' && await prefilter(section.value.prefilter, webhookPayload(notice))) return;
    if (agentChannel) {
      try { await agentChannel(notice); }
      catch (error) {
        // 只记录的事件（例如来自幕僚长自己）不是投递失败。
        if ((error as { suppressed?: boolean })?.suppressed) throw error;
        failed('paseo-agent', error);
        if (error instanceof AgentChannelError && error.unknown) throw Object.assign(Error(error.message), { suppressed: true, phase: 'delivery-unknown', reason: error.agentFailure });
        throw error;
      }
      health.clear();
      await audit({ phase: 'delivered', notice });
      return;
    }
    let credentials: WebhookCredentials;
    try { credentials = await webhookCredentials(section.value.webhook); }
    catch (error) { if (!abort.signal.aborted) health.failed('webhook-credentials', { credentials: true }); throw error; }
    try { await postNotice(notice, credentials, abort.signal); }
    catch (error) {
      const failure = failed(credentialFingerprint(credentials).fingerprint, error);
      if (notice.event === 'host_compatibility' && !('httpStatus' in failure)) {
        throw Object.assign(Error('宿主告警 Webhook 回执未知'), { suppressed: true, phase: 'delivery-unknown', reason: 'network' });
      }
      throw error;
    }
    health.clear();
    await audit({ phase: 'delivered', notice });
  }, async () => false, audit);
  const sweep = async () => { if (pruneAutomationSeen(engine.state.seen, Date.now())) await saveState(path, engine.state); };
  const tick = () => engine.serial(() => measureTask('deliver-notifications', async () => { await sweep(); await engine.tick(); await sweep(); }));
  let polling: Promise<void> | null = null;
  const timer = setInterval(() => {
    polling ??= tick().catch(() => {}).finally(() => { polling = null; });
  }, 1000);
  timer.unref?.();
  return {
    send: (event: EventName, data: unknown, key: string) => engine.serial(async () => { await sweep(); await engine.enqueue(event, '', data, key); const job = engine.state.outbox.find(item => item.notice.key === key); if (job) { job.notice.id = key; await saveState(path, engine.state); } await engine.tick(); await sweep(); }),
    /** 连续投递失败达到阈值时的告警文案；没有达到返回 null。 */
    alert: () => health.alert(),
    stop: async () => { clearInterval(timer); abort.abort(); await polling; },
  };
}
