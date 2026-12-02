import { join } from 'node:path';
import type { SharedDaemon } from '../../core/daemon.ts';
import type { LoadedMachineConfig } from '../../core/machine-config.ts';
import { AgentChannelError, channelOpener, createAgentChannel, type AgentChannelHost } from '../answer-escalation/agent-channel.ts';
import type { EscalationSection } from '../answer-escalation/config.ts';
import { prefilter } from '../answer-escalation/prefilter.ts';
import { postNotice, webhookCredentials, webhookPayload } from '../answer-escalation/webhook.ts';
import { createAuditWriter } from '../../notify/audit.ts';
import { Engine } from '../../notify/engine.ts';
import { loadState, saveState } from '../../notify/store.ts';
import type { EventName } from '../../notify/protocol.ts';

export function pruneAutomationSeen(seen: Record<string, number>, now: number) {
  let changed = false;
  for (const [key, at] of Object.entries(seen)) {
    if ((key.startsWith('capacity:') || key.startsWith('lb_exception:') || key.startsWith('main_migrated:') || key.startsWith('main_migration_planned:')) && now - at >= 24 * 3600_000) { delete seen[key]; changed = true; }
  }
  return changed;
}

/**
 * 独立持久队列，沿用升级通知的投递通道和预筛配置：escalation.channel 为 paseo-agent 时排队发给幕僚长会话，
 * 否则 POST 到 escalation.webhook。幕僚长通道发送报错时结果未知，不重发（审计记 delivery-unknown）。
 * 容量事件约每 9 分钟一条、负载较大，幕僚长派发前用 capacity.snapshot 实时查：幕僚长通道下只记录，不发送。
 * 送达后审计写 delivered。不受升级通知页面开关控制（与改动前一致）。
 */
export async function createNotifier(machine: LoadedMachineConfig, directory: string, options: { daemon?: Pick<SharedDaemon, 'ready'>; open?: (serverId: string | undefined) => Promise<AgentChannelHost> } = {}) {
  const section = machine.section<EscalationSection>('escalation');
  if (!section.ok) throw Error(section.error);
  const path = join(directory, 'notification-state.json');
  const writeAudit = createAuditWriter(join(directory, 'notification-events.jsonl'));
  const audit = (entry: Record<string, unknown>) => writeAudit({ phase: entry.phase, event: (entry.notice as { event?: string } | undefined)?.event ?? entry.event, ...(entry.reason ? { reason: entry.reason } : {}) });
  const state = await loadState(path);
  const abort = new AbortController();
  const open = options.open ?? (options.daemon ? channelOpener(() => options.daemon!.ready(), abort.signal) : null);
  if (section.value.channel === 'paseo-agent' && !open) throw Error('升级通知通道为 paseo-agent，但没有守护进程连接');
  const agentChannel = section.value.channel === 'paseo-agent' ? createAgentChannel({ target: section.value.target, open: open! }) : null;
  const engine = new Engine({ hostId: machine.machine ?? 'local', machine: machine.machine ?? 'local', delivery: 'live', mains: [], children: {}, coalesceWindowSeconds: 0 }, state, s => saveState(path, s), async notice => {
    if (agentChannel && notice.event === 'capacity') throw Object.assign(Error('容量事件不发给幕僚长会话，仅记录'), { suppressed: true });
    if (await prefilter(section.value.prefilter, webhookPayload(notice))) return;
    if (agentChannel) {
      try { await agentChannel(notice); }
      catch (error) {
        if (error instanceof AgentChannelError && error.unknown) throw Object.assign(Error(error.message), { suppressed: true, phase: 'delivery-unknown', reason: error.agentFailure });
        throw error;
      }
      await audit({ phase: 'delivered', notice });
      return;
    }
    await postNotice(notice, await webhookCredentials(section.value.webhook), abort.signal);
    await audit({ phase: 'delivered', notice });
  }, async () => false, audit);
  const sweep = async () => { if (pruneAutomationSeen(engine.state.seen, Date.now())) await saveState(path, engine.state); };
  const tick = () => engine.serial(async () => { await sweep(); await engine.tick(); await sweep(); });
  const timer = setInterval(() => { void tick().catch(() => {}); }, 1000);
  timer.unref?.();
  return {
    send: (event: EventName, data: unknown, key: string) => engine.serial(async () => { await sweep(); await engine.enqueue(event, '', data, key); const job = engine.state.outbox.find(item => item.notice.key === key); if (job) { job.notice.id = key; await saveState(path, engine.state); } await engine.tick(); await sweep(); }),
    stop: () => { clearInterval(timer); abort.abort(); },
  };
}
