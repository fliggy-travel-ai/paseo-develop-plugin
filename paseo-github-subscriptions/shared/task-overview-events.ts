import {
  ACCEPTANCE_RESULT_LABELS,
  TASK_OVERVIEW_LIMITS,
  TICKET_STATUS_LABELS,
  type AcceptanceResult,
  type OddStage,
  type TaskOverviewEvent,
  type TaskOverviewEventKind,
  type TaskOverviewView,
  type TicketNode,
} from './task-overview.ts';

/**
 * 事件：插件每次推导后，比较前后两次视图，把下面的变化写成事件（雏形第 4.5 节）。
 * 文字用任务名称和会话名称，不用编号。第一次推导（没有上一次视图）不写事件，避免插件重启时刷屏。
 * 退回、登记拓扑、验收轮次由会话工具写入时直接调用 `makeEvent` 生成。
 */

/**
 * 生成事件。编号由时间、种类、对象和细分键组成，同一需求内唯一。
 * `detail` 用来区分同一时间、同一对象的同类事件（例如同一批登记中同一工单的两轮验收、两次退回）。
 */
export function makeEvent(input: {
  at: string;
  kind: TaskOverviewEventKind;
  tone: TaskOverviewEvent['tone'];
  text: string;
  ticket?: string;
  sessionId?: string;
  by?: string;
  detail?: string;
}): TaskOverviewEvent {
  const subject = input.ticket ?? input.sessionId ?? '';
  return {
    id: `${input.at}#${input.kind}#${subject}${input.detail ? `#${input.detail}` : ''}`,
    at: input.at,
    kind: input.kind,
    tone: input.tone,
    text: input.text,
    ...(input.ticket ? { ticket: input.ticket } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.by ? { by: input.by } : {}),
  };
}

const ENDED_STATES = new Set(['closed', 'error']);

/** 比较前后两次视图生成事件。两次视图都要是 `status: 'ok'`，否则返回空数组。 */
export function diffTaskOverviewViews(previous: TaskOverviewView | null, next: TaskOverviewView, at: string): TaskOverviewEvent[] {
  if (!previous || previous.status !== 'ok' || next.status !== 'ok') return [];
  const events: TaskOverviewEvent[] = [];
  const add = (kind: TaskOverviewEventKind, tone: TaskOverviewEvent['tone'], text: string, ref: { ticket?: string; sessionId?: string } = {}) =>
    events.push(makeEvent({ at, kind, tone, text, ...ref }));

  if (previous.stages.current !== next.stages.current && next.stages.current) {
    add('stage.changed', next.stages.current === '已完成' ? 'good' : 'info', `需求进入阶段：${next.stages.current}`);
  }

  const before = new Map(previous.tickets.map(node => [node.key, node]));
  for (const node of next.tickets) {
    const old = before.get(node.key);
    if (!old) continue;
    ticketEvents(old, node, add);
  }

  const oldSessions = new Map(previous.sessions.map(card => [card.agentId, card]));
  for (const card of next.sessions) {
    const old = oldSessions.get(card.agentId);
    const owner = ticketNames(next, card.tickets);
    const prefix = owner ? `${owner}：` : '';
    if (!old) {
      if (card.lifecycle === 'active' && !ENDED_STATES.has(card.state)) add('session.started', 'info', `${prefix}${card.title}开始`, { sessionId: card.agentId });
      continue;
    }
    if (old.lifecycle !== 'archived' && card.lifecycle === 'archived') {
      add('session.archived', 'info', `${prefix}${card.title}已归档`, { sessionId: card.agentId });
    } else if (old.lifecycle === 'active' && card.lifecycle === 'replaced') {
      const successor = next.sessions.find(other => other.agentId === card.replacedBy);
      add('session.replaced', 'info', `${prefix}${card.title}被${successor ? successor.title : '新会话'}接替`, { sessionId: card.agentId });
    } else if (!ENDED_STATES.has(old.state) && ENDED_STATES.has(card.state)) {
      add('session.ended', card.state === 'error' ? 'bad' : 'info', `${prefix}${card.title}${card.state === 'error' ? '失败' : '结束'}`, { sessionId: card.agentId });
    }
  }
  return events;
}

function ticketEvents(old: TicketNode, node: TicketNode, add: (kind: TaskOverviewEventKind, tone: TaskOverviewEvent['tone'], text: string, ref?: { ticket?: string }) => void) {
  const ref = { ticket: node.key };
  if (old.status !== 'blocked' && node.status === 'blocked') {
    add('blocked.raised', 'bad', `${node.title}变为被阻塞：${node.line ?? '需要你处理'}`, ref);
  } else if (old.status === 'blocked' && node.status !== 'blocked') {
    add('blocked.cleared', 'good', `${node.title}解除阻塞，变为${node.label}`, ref);
  } else if (old.status !== node.status || old.waitingKind !== node.waitingKind) {
    add('ticket.state', node.status === 'done' ? 'good' : 'info', node.status === 'done' ? `${node.title}完成` : `${node.title}变为${statusText(node)}`, ref);
  }

  const oldLoop = old.loop?.level ?? null;
  const newLoop = node.loop?.level ?? null;
  if (oldLoop !== newLoop) {
    if (newLoop) add('loop.changed', 'bad', `${node.title}：${newLoop === 'looping' ? '兜圈子' : '疑似兜圈子'}，${node.loop!.problem}`, ref);
    else add('loop.changed', 'good', `${node.title}：不再${oldLoop === 'looping' ? '兜圈子' : '疑似兜圈子'}`, ref);
  }

  const oldPr = old.pr?.state ?? null;
  const newPr = node.pr?.state ?? null;
  if (newPr !== oldPr) {
    if (newPr === 'merged') add('pr.merged', 'good', `${node.title}：合并请求已合并`, ref);
    else if ((newPr === 'open' || newPr === 'draft') && (oldPr === null || oldPr === 'unknown' || oldPr === 'closed')) {
      add('pr.opened', 'info', `${node.title}：合并请求已打开`, ref);
    }
  }
}

function statusText(node: TicketNode): string {
  return node.status === 'waiting' ? node.label : TICKET_STATUS_LABELS[node.status];
}

function ticketNames(view: TaskOverviewView, keys: readonly string[]): string {
  const titles = keys.map(key => view.tickets.find(node => node.key === key)?.title).filter((title): title is string => !!title);
  return titles.join('、');
}

/** 退回事件。 */
export function reworkEvent(input: { at: string; from: OddStage; to: OddStage; note: string; by: string; seq?: number }): TaskOverviewEvent {
  return makeEvent({ at: input.at, kind: 'rework', tone: 'bad', text: `从${input.from}退回${input.to}：${input.note}`, by: input.by,
    detail: `${input.from}>${input.to}${input.seq === undefined ? '' : `#${input.seq}`}` });
}

/** 登记拓扑事件：一条需求级事件，写新增和删除的工单数。 */
export function topologyEvent(input: { at: string; added: number; removed: number; total: number; by: string }): TaskOverviewEvent {
  return makeEvent({ at: input.at, kind: 'topology.registered', tone: 'info',
    text: `主会话登记任务拓扑：共 ${input.total} 项，新增 ${input.added} 项，删除 ${input.removed} 项`, by: input.by });
}

/** 验收轮次事件。 */
export function acceptanceEvent(input: { at: string; ticket: string; title: string; round: number; result: AcceptanceResult; reason?: string; by: string; seq?: number }): TaskOverviewEvent {
  const tone = input.result === 'passed' ? 'good' : input.result === 'returned' || input.result === 'interrupted' ? 'bad' : 'info';
  return makeEvent({ at: input.at, kind: 'acceptance', tone, ticket: input.ticket, by: input.by,
    detail: `r${input.round}${input.seq === undefined ? '' : `#${input.seq}`}`,
    text: `${input.title}：验收录屏第 ${input.round} 轮${ACCEPTANCE_RESULT_LABELS[input.result]}${input.reason ? `，${input.reason}` : ''}` });
}

/** 追加事件：按编号去重，按时间排序，只保留最近的 `TASK_OVERVIEW_LIMITS.events` 条。 */
export function appendEvents(existing: readonly TaskOverviewEvent[], added: readonly TaskOverviewEvent[], limit: number = TASK_OVERVIEW_LIMITS.events): TaskOverviewEvent[] {
  const byId = new Map(existing.map(event => [event.id, event]));
  for (const event of added) byId.set(event.id, event);
  return [...byId.values()].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)).slice(-limit);
}

/** 读取某个时间之后的事件，旧的在前。 */
export function eventsSince(events: readonly TaskOverviewEvent[], since: string | undefined): TaskOverviewEvent[] {
  const sorted = [...events].sort((a, b) => a.at.localeCompare(b.at));
  return since ? sorted.filter(event => event.at > since) : sorted;
}
