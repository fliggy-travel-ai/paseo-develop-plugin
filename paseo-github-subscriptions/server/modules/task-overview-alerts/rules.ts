import type { AttentionItem, SessionCard, TaskOverviewNeedFile, TaskOverviewView } from '../../../shared/task-overview.ts';
import { isRunningState, registeredNeedYou } from '../../../shared/task-overview-derive.ts';

/**
 * 任务概览告警规则（雏形第 4.2、4.4 节和细化文档的修改）。纯函数，时间由调用方传入。
 *
 * 告警记录存在需求文件的 `alerts` 中，键：
 * - `context:<会话>`：上下文达到阈值。占用回到阈值以下（`ok`）时清除，下次越过再发。上下文暂时未知时保留，不算恢复。
 * - `context-unknown:<会话>`：上下文未知且会话在运行、创建超过 `unknownReviewMinutes`。只提示一次，上下文有数字后清除。
 * - `stuck:<会话>`：卡住（运行中超过 `stuckMinutes` 没有活动）。不再卡住时清除。
 * - `need-you:<卡点键>`：主会话登记的「需要你」已语音播报。卡点解除时清除。
 *
 * 会话不在视图中时：视图是“部分数据”就保留记录（可能只是另一台主机读不到），否则清除。被接替和已归档的会话清除记录、不再告警。
 */
export interface AlertSwitches {
  alertContext: boolean;
  alertStuck: boolean;
}

export interface AlertCondition {
  key: string;
  agentId: string;
  /** 消息中的一行。 */
  line: string;
}

const SOURCE_LABELS: Record<string, string> = { provider: 'Provider 报告', 'estimate-input': '按输入 token 估算' };

const tokens = (value: number | undefined | null) => (value === undefined || value === null ? '?' : `${Math.round(value / 1000)}k`);

function sessionName(card: SessionCard, view: TaskOverviewView): string {
  const host = view.hosts.find(item => item.hostId === card.hostId)?.name ?? card.hostId;
  return `子会话「${card.title}」（${card.agentId}，主机 ${host}）`;
}

function minutesSince(iso: string | null, nowMs: number): number | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  return Number.isFinite(at) ? Math.max(0, Math.round((nowMs - at) / 60_000)) : null;
}

/** 当前成立的告警条件。 */
export function currentConditions(view: TaskOverviewView, switches: AlertSwitches, thresholds: { stuckMinutes: number; unknownReviewMinutes: number }, nowMs: number): AlertCondition[] {
  if (view.status !== 'ok') return [];
  const conditions: AlertCondition[] = [];
  for (const card of view.sessions) {
    if (card.lifecycle !== 'active' || card.agentId === view.mainAgentId) continue;
    const name = sessionName(card, view);
    const context = card.context;
    if (switches.alertContext && context.level === 'near') {
      conditions.push({
        key: `context:${card.agentId}`, agentId: card.agentId,
        line: `${name}上下文 ${tokens(context.usedTokens)}${context.maxTokens ? ` / ${tokens(context.maxTokens)}` : ''} tokens（来源：${SOURCE_LABELS[context.source] ?? context.source}），已达到阈值 ${tokens(context.thresholdTokens)}。请安排收尾，或换新会话接手。`,
      });
    }
    if (switches.alertContext && context.level === 'unknown' && context.needsManualCheck && isRunningState(card.state)) {
      conditions.push({
        key: `context-unknown:${card.agentId}`, agentId: card.agentId,
        line: `${name}的上下文用量未知（${context.unknownReason === 'no-data' ? '还没有用量数据，例如守护进程重启后尚未完成一轮' : 'Provider 不报告上下文用量'}），当前这一轮已运行超过 ${thresholds.unknownReviewMinutes} 分钟。请人工检查它的上下文占用。`,
      });
    }
    if (switches.alertStuck && card.state === 'stuck') {
      const minutes = minutesSince(card.lastActivityAt, nowMs);
      conditions.push({
        key: `stuck:${card.agentId}`, agentId: card.agentId,
        line: `${name}在运行，但已 ${minutes ?? `超过 ${thresholds.stuckMinutes}`} 分钟没有活动（阈值 ${thresholds.stuckMinutes} 分钟${card.lastActivityAt ? `，最后活动 ${card.lastActivityAt}` : ''}）。请检查它是否卡住。`,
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
    if (kind !== 'context' && kind !== 'context-unknown' && kind !== 'stuck') continue;
    const card = cards.get(subject);
    if (!card) { if (!view.partial) removed.push(key); continue; }
    if (card.lifecycle !== 'active') { removed.push(key); continue; }
    if (kind === 'context' && card.context.level === 'ok') removed.push(key);
    if (kind === 'context-unknown' && card.context.source !== 'unknown') removed.push(key);
    if (kind === 'stuck' && card.state !== 'stuck') removed.push(key);
  }
  return removed;
}

/** 给主会话的消息：同一需求一次推导中新出现的条件合成一条。 */
export function alertMessage(view: TaskOverviewView, conditions: readonly AlertCondition[]): string {
  const title = view.need ? `需求 ${view.need.key}「${view.need.title}」` : '任务概览';
  return [`【任务概览告警】${title}：`, ...conditions.map(condition => `- ${condition.line}`), '同一条件持续时不再重复提醒，恢复后再越过时会再提醒。'].join('\n');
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
