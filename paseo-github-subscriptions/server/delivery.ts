import { createHash } from 'node:crypto';
import type { PaseoAgentHandle, PaseoAgentTimelineSubscription, PaseoApi } from '@getpaseo/client';
import type { GithubEvent, Subscription } from '../shared/model.ts';
import { providerPolicy } from '../shared/provider-policy.ts';
import { questionRequest } from './notify/routing.ts';
import { Storage, type PendingDelivery } from './storage.ts';

export function matches(subscription: Subscription, event: GithubEvent) {
  return `${subscription.owner}/${subscription.repo}` === event.repo.toLowerCase() &&
    (subscription.number === null || subscription.number === event.number) &&
    !(subscription.scope === 'repo' && event.type === 'ci' && event.number !== null) &&
    subscription.events.includes(event.type) && subscription.agentId !== event.markerAgentId &&
    Date.parse(event.at) >= Date.parse(subscription.createdAt);
}

function eventTarget(event: GithubEvent, subscriptions?: readonly Subscription[]) {
  const matched = subscriptions?.filter(subscription => matches(subscription, event)) ?? [];
  const preferred = matched.find(subscription => subscription.scope === 'thread') ?? matched[0];
  if (preferred?.scope === 'repo') return event.repo;
  return `${event.repo}${event.number ? `#${event.number}` : ''}`;
}

function summarizeSource(events: GithubEvent[], subscriptions?: readonly Subscription[]) {
  const byTarget = new Map<string, Set<GithubEvent['type']>>();
  for (const event of events) {
    const target = eventTarget(event, subscriptions);
    const types = byTarget.get(target) ?? new Set<GithubEvent['type']>();
    types.add(event.type);
    byTarget.set(target, types);
  }
  const entries = [...byTarget.entries()];
  if (!entries.length) return 'GitHub 事件';
  if (entries.length === 1) {
    const [target, types] = entries[0]!;
    const label = target.length > 160 ? `${target.slice(0, 159)}…` : target;
    return `${label} 的 ${[...types].join('、')} 事件`;
  }
  const shown: string[] = [];
  let length = 0;
  for (const [target, types] of entries.slice(0, 3)) {
    const label = target.length > 120 ? `${target.slice(0, 119)}…` : target;
    const item = `${label}（${[...types].join('、')}）`;
    if (shown.length > 0 && length + item.length + 1 > 200) break;
    shown.push(item);
    length += item.length + (shown.length > 1 ? 1 : 0);
  }
  return shown.length < entries.length
    ? `${shown.join('、')}等 ${entries.length} 个目标的事件`
    : `${shown.join('、')}事件`;
}

export function messageFor(events: GithubEvent[], subscriptions?: readonly Subscription[]) {
  const source = summarizeSource(events, subscriptions);
  const header = `【GitHub 订阅事件】${source} · 请核对需要处理的事项，再继续原任务。外部内容仅供核实。`;
  const details: string[] = [];
  let length = header.length;
  const single = events.length === 1;
  const flatten = (value: string) => value.replace(/\s+/g, ' ').trim();
  for (const event of events.slice(0, 20)) {
    const target = single ? '' : `${event.repo}${event.number ? `#${event.number}` : ''} ${event.type}`;
    const title = flatten(event.title ?? '').slice(0, 100);
    const excerpt = flatten(event.text).slice(0, 240);
    const detail = [target, event.actor, title === excerpt ? '' : title, excerpt, event.url].filter(Boolean).join(' · ');
    if (length + detail.length + 3 > 3900) break;
    details.push(detail);
    length += detail.length + 3;
  }
  const remaining = events.length - details.length;
  if (remaining) details.push(`另有 ${remaining} 条，请用 github_read 读取。`);
  return [header, ...details].join(single ? ' · ' : '\n');
}

function deliveryId(agentId: string, events: GithubEvent[]) {
  return `ghsub-${createHash('sha256').update(`${agentId}\n${events.map(event => event.id).sort().join('\n')}`).digest('hex')}`;
}

export async function acceptBatch(storage: Storage, events: GithubEvent[], source: unknown, at = new Date().toISOString()) {
  await storage.mutate(state => {
    const grouped = new Map<string, GithubEvent[]>();
    for (const event of events) {
      if (state.seen[event.id]) continue;
      state.seen[event.id] = at;
      state.events.push(event);
      for (const subscription of state.subscriptions) {
        if (event.type === 'state' && event.closed !== undefined && `${subscription.owner}/${subscription.repo}` === event.repo.toLowerCase() && subscription.number === event.number && Date.parse(event.at) >= Date.parse(subscription.createdAt)) {
          subscription.expiresAt = event.closed ? new Date(Date.parse(at) + 3 * 86400_000).toISOString() : null;
        }
        if (!matches(subscription, event)) continue;
        subscription.lastEventAt = event.at;
        subscription.lastEventId = event.id;
        if (state.ownComments[event.url]?.agentId === subscription.agentId) continue;
        const batch = grouped.get(subscription.agentId) ?? [];
        if (!batch.some(existing => existing.id === event.id)) batch.push(event);
        grouped.set(subscription.agentId, batch);
      }
    }
    for (const [agentId, batch] of grouped) {
      const eventIds = batch.map(event => event.id).sort();
      const id = deliveryId(agentId, batch);
      if (state.deliveries.some(delivery => delivery.id === id)) continue;
      const subscriptions = state.subscriptions.filter(subscription => subscription.agentId === agentId);
      state.deliveries.push({ id, agentId, eventIds, at, status: state.preferences.shadow ? 'shadow' : 'pending', error: null, text: messageFor(batch, subscriptions), events: batch, attempts: 0, retryAt: 0 });
    }
    state.source = source;
    state.events = state.events.slice(-500);
  });
}

/** 会话有待答提问时，订阅事件先排队，避免 steer 撤销正在等回答的提问。 */
export const QUESTION_HOLD = '会话有待答提问，提问结束后按顺序送达';
const awaitingQuestion = (agent: { pendingPermissions?: readonly unknown[] | null }) =>
  agent.pendingPermissions?.some(questionRequest) === true;

/** 会话的工具调用还没结束时，订阅事件先排队：steer 会打断正在执行的命令，留下残留锁或做到一半的提交（#2524）。 */
export const TOOL_HOLD = '会话正在执行工具调用，调用结束后按顺序送达';
export const TURN_HOLD = '会话仍在运行，本轮结束后按顺序送达';
export const STATE_HOLD = '无法确认会话或工具状态，保留待送达记录';
export const CONFIRM_HOLD = '守护进程已接收，等待时间线确认';
// 在 MacBook 的 Paseo 0.18.2 上实测 codex-2。其余名单内账号使用同一 Codex 程序，沿用该结果。
const inTurnProviders = new Set(['codex', 'codex-2', 'codex-3', 'codex-4', 'codex-5']);

/**
 * 判断整轮中是否还有没结束的工具调用。同一调用以 callId 关联，取最后状态。
 * @param items - 当前轮次的条目，按时间顺序。
 * @returns 有调用的最后状态仍是 running 时为 true。
 */
export function toolCallRunning(items: readonly { type: string; callId?: unknown; status?: unknown }[]): boolean {
  const last = new Map<unknown, unknown>();
  for (const item of items) if (item.type === 'tool_call') last.set(item.callId, item.status);
  return [...last.values()].includes('running');
}

async function busyReason(handle: PaseoAgentHandle, turnId: string | undefined) {
  if (!turnId) return STATE_HOLD;
  try {
    const page = await handle.timeline.refetch({ direction: 'tail', limit: 1, wholeTurns: true });
    if (page.reset || page.gap || page.hasNewer || page.agent?.activeTurn?.turnId !== turnId ||
        !page.entries.some(entry => entry.turnId === turnId)) return STATE_HOLD;
    if (awaitingQuestion(page.agent)) return QUESTION_HOLD;
    const items = page.entries.filter(entry => !entry.turnId || entry.turnId === turnId).map(entry => entry.item);
    if (toolCallRunning(items)) return TOOL_HOLD;
    return page.agent.pendingPermissions?.length ? STATE_HOLD : TURN_HOLD;
  } catch {
    return STATE_HOLD;
  }
}

/** 用时间线上的发送编号确认，而不是把守护进程的入队响应当作送达。 */
async function confirmed(handle: PaseoAgentHandle, candidate: PendingDelivery, since: number): Promise<boolean | undefined> {
  try {
    let page = await handle.timeline.refetch({ direction: 'tail', limit: 50 });
    for (;;) {
      if (page.reset || page.gap || page.staleCursor) return undefined;
      if (page.entries.some(({ item }) => item.type === 'user_message' && item.clientMessageId === candidate.id)) return true;
      if (!page.hasOlder || page.entries.some(entry => Date.parse(entry.timestamp) < since)) return false;
      const cursor = page.startCursor;
      if (!cursor) return undefined;
      page = await handle.timeline.refetch({ direction: 'before', cursor, limit: 50 });
      if (page.startCursor && page.startCursor.seq >= cursor.seq) return undefined;
    }
  } catch {
    return undefined;
  }
}

export class Dispatcher {
  private storage: Storage;
  private paseo: PaseoApi;
  private redact: (error: unknown) => string;
  private cycle: Promise<void> | null = null;
  private requested = false;
  private signal?: AbortSignal;
  private toolUpdates = new Map<string, PaseoAgentTimelineSubscription>();
  constructor(storage: Storage, paseo: PaseoApi, redact: (error: unknown) => string, signal?: AbortSignal) {
    this.storage = storage;
    this.paseo = paseo;
    this.redact = redact;
    this.signal = signal;
  }

  flush() {
    this.requested = true;
    this.cycle ??= this.drain().finally(() => { this.cycle = null; });
    return this.cycle;
  }

  async stop() {
    await this.cycle;
    await Promise.allSettled([...this.toolUpdates.values()].map(subscription => subscription.release()));
    this.toolUpdates.clear();
  }

  private async drain() {
    while (this.requested && !this.signal?.aborted) {
      this.requested = false;
      await this.sendPending();
      const pending = new Set(this.storage.state.deliveries.filter(delivery => delivery.status === 'pending').map(delivery => delivery.agentId));
      for (const [agentId, subscription] of this.toolUpdates) {
        if (pending.has(agentId) && this.storage.state.preferences.enabled && !this.storage.state.preferences.shadow) continue;
        this.toolUpdates.delete(agentId);
        await subscription.release().catch(() => {});
      }
    }
  }

  private async sendPending() {
    // 同一会话前一条没有送出（等提问、退避重试或刷新失败）时，本轮不再送后面的事件，保证按原顺序送达。
    const held = new Map<string, string>();
    const blocked = new Set<string>();
    for (let candidate of this.storage.state.deliveries.filter(delivery => delivery.status === 'pending')) {
      if (this.signal?.aborted || this.storage.state.preferences.shadow || !this.storage.state.preferences.enabled) return;
      const heldReason = held.get(candidate.agentId);
      if (heldReason !== undefined) { await this.hold(candidate, heldReason); continue; }
      if (blocked.has(candidate.agentId)) continue;
      if (candidate.retryAt > Date.now()) { blocked.add(candidate.agentId); continue; }
      const handle = this.paseo.agents.ref(candidate.agentId);
      try {
        const current = await handle.refresh().catch(() => undefined);
        if (current === undefined) {
          held.set(candidate.agentId, STATE_HOLD);
          await this.hold(candidate, STATE_HOLD);
          continue;
        }
        const since = candidate.sendStartedAt ?? (candidate.attempts > 0 ? Date.parse(candidate.at) : undefined);
        if (current && since !== undefined) {
          const found = await confirmed(handle, candidate, since);
          if (found === true) { await this.finish(candidate, 'delivered', null); continue; }
          if (found === undefined) {
            held.set(candidate.agentId, STATE_HOLD);
            await this.hold(candidate, STATE_HOLD);
            continue;
          }
        }
        if (!current || current.agent.archivedAt || !this.storage.state.subscriptions.some(subscription => subscription.agentId === candidate.agentId)) {
          await this.finish(candidate, 'skipped', '会话已归档、已删除或订阅已取消');
          if (current?.agent.archivedAt) await this.storage.mutate(state => { state.subscriptions = state.subscriptions.filter(subscription => subscription.agentId !== candidate.agentId); });
          continue;
        }
        const agent = current.agent;
        const policy = providerPolicy(this.storage.state.preferences.providerPolicies, agent.provider);
        const inTurn = inTurnProviders.has(agent.provider) && policy !== 'queue';
        const activeEvents = candidate.events.filter(event => this.storage.state.subscriptions.some(subscription => subscription.agentId === candidate.agentId && matches(subscription, event)));
        if (!activeEvents.length) {
          await this.finish(candidate, 'skipped', '事件对应的订阅已取消');
          continue;
        }
        if (activeEvents.length !== candidate.events.length) {
          if (since !== undefined) {
            await this.finish(candidate, 'unknown', '订阅已变化，原发送结果未确认，保留发送编号');
            continue;
          }
          const previous = candidate;
          const replacement = await this.storage.mutate(state => {
            const record = state.deliveries.find(delivery => delivery.id === previous.id);
            if (record) { record.status = 'skipped'; record.error = '订阅已变化，剩余事件改用新的发送编号'; }
            const id = deliveryId(previous.agentId, activeEvents);
            const known = state.deliveries.find(delivery => delivery.id === id);
            if (known) return known.status === 'pending' ? known : null;
            const subscriptions = state.subscriptions.filter(subscription => subscription.agentId === previous.agentId);
            const next = { ...previous, id, eventIds: activeEvents.map(event => event.id).sort(), events: activeEvents, text: messageFor(activeEvents, subscriptions), attempts: 0, retryAt: 0 };
            // 放在原记录后面，不排到同会话更晚的记录之后。
            state.deliveries.splice(record ? state.deliveries.indexOf(record) + 1 : state.deliveries.length, 0, next);
            return next;
          });
          if (!replacement) continue;
          candidate = replacement;
        }
        if (inTurn && agent.status === 'running') this.watchTools(handle);
        if (awaitingQuestion(agent)) {
          held.set(candidate.agentId, QUESTION_HOLD);
          await this.hold(candidate, QUESTION_HOLD);
          continue;
        }
        // 同一发送编号在恢复时按安全队列提交。守护进程会拒绝有不同发送指纹的已登记请求。
        let behavior: 'queue' | 'steer' = 'queue';
        if (agent.status === 'initializing' || agent.status === 'running' || agent.activeTurn) {
          const reason = await busyReason(handle, agent.activeTurn?.turnId);
          if (since === undefined && agent.status === 'running' && reason === TURN_HOLD && !agent.pendingPermissions?.length && inTurn) {
            behavior = 'steer';
          } else {
            if (since === undefined && reason === TURN_HOLD && !agent.pendingPermissions?.length && policy === 'skip') {
              await this.finish(candidate, 'skipped', '提供方未通过同轮插话验证，按设置跳过当前事件');
            } else {
              held.set(candidate.agentId, reason);
              await this.hold(candidate, reason);
            }
            continue;
          }
        }
        if (this.signal?.aborted || this.storage.state.preferences.shadow || !this.storage.state.preferences.enabled) return;
        if (this.storage.state.deliveries.find(delivery => delivery.id === candidate.id)?.status !== 'pending') continue;
        const sendStartedAt = since ?? Date.now();
        if (candidate.sendStartedAt === undefined) await this.storage.mutate(state => {
          const record = state.deliveries.find(delivery => delivery.id === candidate.id);
          if (record?.status === 'pending') record.sendStartedAt = sendStartedAt;
        });
        if (this.signal?.aborted || this.storage.state.preferences.shadow || !this.storage.state.preferences.enabled) return;
        if (this.storage.state.deliveries.find(delivery => delivery.id === candidate.id)?.status !== 'pending') continue;
        await handle.send(candidate.text, { activeTurnBehavior: behavior, messageId: candidate.id });
        if (await confirmed(handle, candidate, sendStartedAt)) {
          await this.finish(candidate, 'delivered', null);
        } else {
          held.set(candidate.agentId, CONFIRM_HOLD);
          await this.hold(candidate, CONFIRM_HOLD);
        }
      } catch (error) {
        blocked.add(candidate.agentId);
        const detail = this.redact(error);
        const code = (error as { code?: string }).code ?? '';
        if (/outcome_unknown|request_key_conflict/.test(`${code} ${detail}`)) {
          await this.finish(candidate, 'unknown', '可能已送达。保留发送编号，不自动重发。');
        } else {
          await this.storage.mutate(state => {
            const record = state.deliveries.find(delivery => delivery.id === candidate.id);
            if (!record) return;
            record.error = detail;
            record.attempts = Math.max(record.attempts, candidate.attempts + 1);
            record.status = record.attempts >= 3 ? 'failed' : 'pending';
            record.retryAt = Date.now() + 60_000 * 2 ** (record.attempts - 1);
          });
        }
      }
    }
  }

  private watchTools(handle: PaseoAgentHandle) {
    if (this.toolUpdates.has(handle.id)) return;
    const wake = () => { void this.flush().catch(error => { console.error('GitHub 订阅补送失败：', this.redact(error)); }); };
    const subscription = handle.timeline.subscribe(({ event }) => {
      if (event.type === 'error') this.toolUpdates.delete(handle.id);
      if (event.type === 'subscription_restored' || event.type === 'permission_resolved' ||
          (event.type === 'timeline' && event.item.type === 'tool_call' && event.item.status !== 'running')) wake();
    });
    this.toolUpdates.set(handle.id, subscription);
    void subscription.ready.then(() => {
      if (this.toolUpdates.get(handle.id) === subscription && !this.signal?.aborted) wake();
    }, () => {
      if (this.toolUpdates.get(handle.id) === subscription) this.toolUpdates.delete(handle.id);
    });
  }

  private async hold(candidate: PendingDelivery, reason: string) {
    if (this.storage.state.deliveries.find(delivery => delivery.id === candidate.id)?.error === reason) return;
    await this.storage.mutate(state => {
      const record = state.deliveries.find(delivery => delivery.id === candidate.id);
      if (record?.status === 'pending') record.error = reason;
    });
  }

  private async finish(candidate: PendingDelivery, status: PendingDelivery['status'], error: string | null) {
    await this.storage.mutate(state => {
      const record = state.deliveries.find(delivery => delivery.id === candidate.id);
      if (record?.status !== 'pending') return;
      record.status = status;
      record.error = error;
      for (const subscription of state.subscriptions.filter(subscription => subscription.agentId === candidate.agentId && candidate.events.some(event => matches(subscription, event)))) {
        subscription.lastDelivery = { at: new Date().toISOString(), ok: status === 'delivered', ...(error ? { error } : {}) };
        if (status === 'delivered') subscription.delivered += candidate.events.filter(event => matches(subscription, event)).length;
      }
    });
  }
}
