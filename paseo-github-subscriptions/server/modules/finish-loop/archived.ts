import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import type { DaemonConnection } from '../../core/daemon.ts';
import { atomicWrite } from '../../storage.ts';
import { DeliveryHealth } from '../answer-escalation/delivery-health.ts';

const MESSAGE_PREFIX = 'paseo-agent-message:';
const NOTIFICATION_TOOLS = new Set(['agent_finished', 'agent_needs_permission', 'agent_errored', 'agent_closed']);
const StateSchema = z.record(z.string(), z.enum(['started', 'queued', 'target-missing', 'unknown', 'unavailable']));
type State = z.infer<typeof StateSchema>;
type AlertResult = Exclude<State[string], 'started'>;
type TimelinePage = Awaited<ReturnType<DaemonConnection['client']['fetchAgentTimeline']>>;

/** 只把本轮起始的 Paseo 通知当作唤醒证据。用户输入合并进本轮时，无法确认是哪条消息触发。 */
export function archivedWake(page: Pick<TimelinePage, 'entries' | 'gap' | 'hasOlder'>, turnId: string, archivedAt: string): boolean {
  const rows = page.entries.filter(entry => entry.turnId === turnId);
  const first = rows[0];
  const item = first?.item;
  return !page.gap && !(page.hasOlder && page.entries[0]?.turnId === turnId) &&
    item?.type === 'tool_call' && item.status === 'completed' && item.detail.type === 'plain_text' &&
    NOTIFICATION_TOOLS.has(item.name) && item.callId.startsWith(MESSAGE_PREFIX) &&
    Number.isFinite(Date.parse(archivedAt)) && Date.parse(first.timestamp) >= Date.parse(archivedAt) &&
    !rows.some(row => row.item.type === 'user_message');
}

interface Ports {
  notify(id: string, recipient: string, serverId: string): Promise<AlertResult>;
  log(line: string): void;
}

async function readState(path: string): Promise<State> {
  try { return StateSchema.parse(JSON.parse(await readFile(path, 'utf8'))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw Error('归档会话唤醒记录读不到或已损坏');
  }
}

/** 调用方串行处理回合事件，并在插件停止时等待已开始的写盘和通知。 */
export class ArchivedWakeAlerts {
  private state: State | null = null;
  private readonly health: DeliveryHealth;
  private readonly path: string;
  private readonly signal: AbortSignal;
  private readonly ports: Ports;

  constructor(path: string, signal: AbortSignal, ports: Ports) {
    this.path = path;
    this.signal = signal;
    this.ports = ports;
    this.health = new DeliveryHealth(ports.log, undefined, '归档会话唤醒通知');
  }

  alert() { return this.health.alert(); }

  async observeTurn(id: string, turnId: string, archivedAt: string, page: TimelinePage, serverId: string) {
    if (this.signal.aborted || !archivedWake(page, turnId, archivedAt)) return;
    const state = this.state ??= await readState(this.path);
    const key = JSON.stringify([id, archivedAt]);
    if (this.signal.aborted || state[key]) return;
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    state[key] = 'started';
    await atomicWrite(this.path, JSON.stringify(state));
    if (this.signal.aborted) return;
    const outcome = await this.ports.notify(randomUUID(), id, serverId);
    state[key] = outcome;
    if (outcome === 'queued') this.health.clear();
    else this.health.failed('paseo-agent', { agent: outcome === 'target-missing' ? 'target-missing' : 'send-failed' });
    this.ports.log(`归档会话 ${id} 被完成通知唤醒，升级通知 ${outcome}`);
    await atomicWrite(this.path, JSON.stringify(state));
  }
}
