import type { AttentionItem, SessionCard, TaskOverviewNeedFile, TaskOverviewThresholds, TaskOverviewView } from '../../../shared/task-overview.ts';
import { contextThresholds, isRunningState, registeredNeedYou } from '../../../shared/task-overview-derive.ts';

export interface AlertSwitches {
  alertContext: boolean;
  alertStuck: boolean;
}

export interface AlertCondition {
  key: string;
  agentId: string;
  hostId: string;
  context: boolean;
  /** 消息中的一行。 */
  line: string;
}

const SOURCE_LABELS: Record<string, string> = { provider: 'Provider 报告', 'estimate-input': '按输入 token 估算' };

const tokens = (value: number | undefined | null) => (value === undefined || value === null ? '?' : `${Math.round(value / 1000)}k`);

function sessionName(card: SessionCard, view: TaskOverviewView): string {
  const host = view.hosts.find(item => item.hostId === card.hostId)?.name ?? card.hostId;
  return `「${card.title.replace(/\s+/g, ' ')}」（${card.agentId}，${host}）`;
}

function minutesSince(iso: string | null, nowMs: number): number | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  return Number.isFinite(at) ? Math.max(0, Math.round((nowMs - at) / 60_000)) : null;
}

/** 当前成立的告警条件。 */
export function currentConditions(view: TaskOverviewView, switches: AlertSwitches, thresholds: Pick<TaskOverviewThresholds, 'smartZoneTokens' | 'contextWindowFraction' | 'unknownReviewMinutes' | 'stuckMinutes'>, nowMs: number): AlertCondition[] {
  if (view.status !== 'ok') return [];
  const conditions: AlertCondition[] = [];
  for (const card of view.sessions) {
    if (card.lifecycle !== 'active' || card.state === 'closed' || card.agentId === view.mainAgentId) continue;
    const name = sessionName(card, view);
    const context = card.context;
    if (switches.alertContext && context.source !== 'unknown' && context.usedTokens !== undefined) {
      const { window, noNewTicket } = contextThresholds(context, thresholds);
      const usage = `${name}上下文 ${tokens(context.usedTokens)}${window !== null ? `/${tokens(context.maxTokens)}` : ''} tokens（${SOURCE_LABELS[context.source]}）`;
      if (window !== null && context.usedTokens >= window) {
        conditions.push({
          key: `context:${card.agentId}:window:${thresholds.contextWindowFraction}`,
          agentId: card.agentId, hostId: card.hostId, context: true,
          line: `${usage}，达到窗口的 ${thresholds.contextWindowFraction * 100}%（${tokens(window)}），请在工单或阶段边界交接。`,
        });
      }
      if (context.usedTokens >= noNewTicket) {
        conditions.push({
          key: `context:${card.agentId}:tokens:${noNewTicket}`,
          agentId: card.agentId, hostId: card.hostId, context: true,
          line: `${usage}，达到 ${tokens(noNewTicket)}，不再派新工单。${window === null ? '请在工单或阶段边界交接。' : ''}`,
        });
      }
    }
    if (switches.alertContext && context.level === 'unknown' && context.needsManualCheck && isRunningState(card.state)) {
      conditions.push({
        key: `context-unknown:${card.agentId}`, agentId: card.agentId, hostId: card.hostId, context: true,
        line: `${name}已运行超过 ${thresholds.unknownReviewMinutes} 分钟，上下文用量未知（${context.unknownReason === 'no-data' ? '暂无用量数据' : 'Provider 未报告'}），请人工核对。`,
      });
    }
    if (switches.alertStuck && card.state === 'stuck') {
      const minutes = minutesSince(card.lastActivityAt, nowMs);
      conditions.push({
        key: `stuck:${card.agentId}`, agentId: card.agentId, hostId: card.hostId, context: false,
        line: `${name}运行中，${minutes ?? `超过 ${thresholds.stuckMinutes}`} 分钟无活动，请检查是否卡住。`,
      });
    }
  }
  return conditions;
}

/** 已有记录中，条件已恢复、应清除的键。 */
export function recoveredKeys(view: TaskOverviewView, alerts: TaskOverviewNeedFile['alerts'], needYouKeys: ReadonlySet<string>, active: ReadonlySet<string>): string[] {
  if (view.status !== 'ok') return [];
  const cards = new Map(view.sessions.map(card => [card.agentId, card]));
  const removed: string[] = [];
  for (const key of Object.keys(alerts)) {
    if (active.has(key)) continue;
    const separator = key.indexOf(':');
    const kind = key.slice(0, separator);
    const subject = key.slice(separator + 1);
    if (kind === 'need-you') {
      if (!needYouKeys.has(subject)) removed.push(key);
      continue;
    }
    if (kind !== 'context-unknown' && kind !== 'stuck') continue;
    if (alerts[key]?.queue) continue;
    const card = cards.get(subject);
    if (!card) { if (!view.partial) removed.push(key); continue; }
    if (card.lifecycle !== 'active' || card.state === 'closed') { removed.push(key); continue; }
    if (kind === 'context-unknown' && card.context.source !== 'unknown') removed.push(key);
    if (kind === 'stuck' && card.state !== 'stuck') removed.push(key);
  }
  return removed;
}

/** 给主会话的消息：同一需求一次推导中新出现的条件合成一条。 */
export function alertMessage(view: TaskOverviewView, conditions: readonly AlertCondition[]): string {
  const need = view.need ? `需求 ${view.need.key} · ` : '';
  return `【任务概览告警】${need}${conditions.map(condition => condition.line).join('\n')}`;
}

/** 人工待办中的「需要你」：主会话登记的卡点。 */
export interface NeedYouEntry {
  need: string;
  needTitle: string;
  /** 卡点键，同一卡点在多次推导中稳定。 */
  key: string;
  text: string;
  ticketTitle: string | null;
  /** 主会话登记的时间。 */
  at: string;
  mainAgentId: string;
}

export function needYouEntries(file: TaskOverviewNeedFile, view: TaskOverviewView): NeedYouEntry[] {
  if (view.status !== 'ok') return [];
  return registeredNeedYou(view.attention).map((item: AttentionItem) => ({
    need: file.need,
    needTitle: file.title,
    key: item.key,
    text: item.text,
    ticketTitle: item.ticketTitle ?? null,
    at: (item.ticket ? file.tickets[item.ticket]?.registered?.at : undefined) ?? file.updatedAt,
    mainAgentId: file.mainAgentId,
  }));
}
