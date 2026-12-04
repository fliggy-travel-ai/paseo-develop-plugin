import {
  ROLE_LABELS,
  TICKET_STATUSES,
  TICKET_STATUS_LABELS,
  TASK_OVERVIEW_LIMITS,
  WAITING_KIND_LABELS,
  type AttentionItem,
  type AttentionKind,
  type AttentionSummary,
  type ContextView,
  type HostState,
  type LoopMark,
  type LoopView,
  type PrFacts,
  type RoleGroup,
  type SessionCard,
  type SessionLifecycle,
  type SessionState,
  type TaskOverviewNeedFile,
  type TaskOverviewSessionFacts,
  type TaskOverviewThresholds,
  type TaskOverviewView,
  type TicketNode,
  type TicketRecord,
  type TicketStatus,
  type Tone,
  type WaitingKind,
} from './task-overview.ts';
import { GOLD_WAITERS, layoutDependencies, waitedByMap } from './task-overview-graph.ts';
import { buildStageBar } from './task-overview-stage.ts';

/**
 * 任务概览的推导规则（雏形第 4 节，加细化文档的修改）。全部是纯函数：时间由调用方传入 `nowMs`。
 */

const MINUTE = 60_000;
const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : null;
};

// ---------------------------------------------------------------------------
// 会话
// ---------------------------------------------------------------------------

/** 角色分组：review 推出评审中，quality 推出验证中；module、ui、scheme、delivery、缺省和未知值都算实现会话。 */
export function roleGroupOf(role: string | null | undefined): RoleGroup {
  if (role === 'review') return 'review';
  if (role === 'quality') return 'quality';
  return 'impl';
}

export function roleLabelOf(role: string | null | undefined): string {
  if (!role) return '子会话';
  return ROLE_LABELS[role] ?? role;
}

/** 生命周期：已归档优先；否则被接替（主会话登记的 `replace` 交接，或接替者的父会话标签指向它，见 `replacedMap`）。 */
export function sessionLifecycle(facts: Pick<TaskOverviewSessionFacts, 'agentId' | 'archivedAt'>, replacedBy: string | null): SessionLifecycle {
  if (facts.archivedAt) return 'archived';
  if (replacedBy) return 'replaced';
  return 'active';
}

/**
 * 会话显示状态，按顺序取第一条成立的：已归档、已关闭、失败、等待（有待处理权限或提问）、
 * 卡住（在运行且超过 `stuckMinutes` 没有活动）、运行中、空闲。
 */
export function sessionState(
  facts: Pick<TaskOverviewSessionFacts, 'archivedAt' | 'status' | 'working' | 'pendingPermissions' | 'pendingQuestions' | 'lastActivityAt'>,
  thresholds: Pick<TaskOverviewThresholds, 'stuckMinutes'>,
  nowMs: number,
): SessionState {
  if (facts.archivedAt) return 'archived';
  if (facts.status === 'closed') return 'closed';
  if (facts.status === 'error') return 'error';
  if (facts.pendingPermissions.length > 0 || facts.pendingQuestions.length > 0) return 'waiting';
  if (facts.working) {
    const last = ms(facts.lastActivityAt);
    if (last !== null && nowMs - last >= thresholds.stuckMinutes * MINUTE) return 'stuck';
    return 'running';
  }
  return 'idle';
}

/** 推导工单状态时算“运行中”的会话状态：卡住仍算在运行。 */
export function isRunningState(state: SessionState): boolean {
  return state === 'running' || state === 'stuck';
}

/** 交接和停派各有门槛；只有 Provider 报告的窗口占用可以按窗口比例判断。 */
export function contextThresholds(
  context: Pick<ContextView, 'source' | 'maxTokens'>,
  thresholds: Pick<TaskOverviewThresholds, 'smartZoneTokens' | 'contextWindowFraction'>,
) {
  const window = context.source === 'provider' && context.maxTokens !== undefined
    ? Math.ceil(context.maxTokens * thresholds.contextWindowFraction)
    : null;
  return { window, noNewTicket: thresholds.smartZoneTokens };
}

/**
 * 上下文阈值：阈值取 smart zone 和“窗口上限 × 比例”中较小的一个。`estimate-input` 没有窗口上限，只用 smart zone。
 * 上下文未知且当前这一轮已运行超过 `unknownReviewMinutes` 时，`needsManualCheck` 为 true。
 * 从本轮开始时间起算，不从会话创建时间起算：守护进程重启后，旧会话开始新一轮时不会立即提示。
 */
export function contextLevel(
  facts: Pick<TaskOverviewSessionFacts, 'context' | 'activeTurnStartedAt'>,
  thresholds: Pick<TaskOverviewThresholds, 'smartZoneTokens' | 'contextWindowFraction' | 'unknownReviewMinutes'>,
  nowMs: number,
): ContextView {
  const { source, usedTokens, maxTokens } = facts.context;
  if (source === 'unknown' || usedTokens === undefined) {
    const turnStarted = ms(facts.activeTurnStartedAt);
    return {
      source: 'unknown',
      ...(facts.context.unknownReason ? { unknownReason: facts.context.unknownReason } : {}),
      thresholdTokens: null,
      level: 'unknown',
      needsManualCheck: turnStarted !== null && nowMs - turnStarted >= thresholds.unknownReviewMinutes * MINUTE,
    };
  }
  const { window, noNewTicket } = contextThresholds(facts.context, thresholds);
  const thresholdTokens = Math.min(noNewTicket, window ?? noNewTicket);
  return {
    source,
    usedTokens,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    thresholdTokens,
    level: usedTokens >= thresholdTokens ? 'near' : 'ok',
    needsManualCheck: false,
  };
}

/**
 * 兜圈子：主会话登记 `looping` 时为“兜圈子”。否则看确定性信号：同名工具调用连续失败达到
 * `loopFailedCalls` 次且错误相同；或 `loopCompactionWindowMinutes` 分钟内压缩上下文达到 `loopCompactions` 次。
 * 主会话登记 `none` 后，只有登记之后出现的信号才算。
 */
export function loopState(
  facts: Pick<TaskOverviewSessionFacts, 'failureStreak' | 'compactions'>,
  mark: LoopMark | undefined,
  thresholds: Pick<TaskOverviewThresholds, 'loopFailedCalls' | 'loopCompactions' | 'loopCompactionWindowMinutes'>,
  nowMs: number,
): LoopView | null {
  if (mark?.level === 'looping') return { level: 'looping', problem: mark.problem || '主会话确认兜圈子', source: 'registered' };
  const clearedAt = mark?.level === 'none' ? ms(mark.at) ?? Number.NEGATIVE_INFINITY : Number.NEGATIVE_INFINITY;
  const streak = facts.failureStreak;
  if (streak && streak.count >= thresholds.loopFailedCalls && (ms(streak.lastAt) ?? 0) > clearedAt) {
    return { level: 'suspect', problem: `同名工具 ${streak.toolName} 连续失败 ${streak.count} 次，错误相同`, source: 'signal' };
  }
  const since = Math.max(nowMs - thresholds.loopCompactionWindowMinutes * MINUTE, clearedAt);
  const recent = facts.compactions.filter(at => (ms(at) ?? 0) > since).length;
  if (recent >= thresholds.loopCompactions) {
    return { level: 'suspect', problem: `${thresholds.loopCompactionWindowMinutes} 分钟内压缩上下文 ${recent} 次`, source: 'signal' };
  }
  return null;
}

/** 会话标题；没有标题时用短编号。 */
export function sessionTitle(facts: Pick<TaskOverviewSessionFacts, 'title' | 'agentId'>): string {
  return facts.title?.trim() || `会话 ${facts.agentId.slice(0, 8)}`;
}

/** “现在在做”：进行中待办的 activeForm 或文字；没有进行中状态时取第一条未完成项（推测）；没有待办时取最后回复（推测）。 */
export function nowDoing(facts: Pick<TaskOverviewSessionFacts, 'todo' | 'lastReply'>): { text: string; guessed: boolean } | null {
  const items = facts.todo?.items ?? [];
  const active = items.find(item => item.status === 'in_progress');
  if (active) return { text: active.activeForm || active.text, guessed: false };
  const open = items.find(item => item.status !== 'completed');
  if (open && facts.todo && !facts.todo.hasProgressState) return { text: open.text, guessed: true };
  if (facts.lastReply?.text) return { text: facts.lastReply.text, guessed: true };
  return null;
}

// ---------------------------------------------------------------------------
// 工单与会话的关联
// ---------------------------------------------------------------------------

/** 从 GitHub Issue 链接取 `owner/repo` 和编号。 */
export function parseIssueUrl(url: string | null | undefined): { repo: string; number: number } | null {
  if (!url) return null;
  const match = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/(?:issues|pull)\/(\d+)(?:[/?#].*)?$/.exec(url.trim());
  return match ? { repo: match[1]!.toLowerCase(), number: Number(match[2]) } : null;
}

/**
 * 会话标签 `issue` 是否指向这个工单 Issue。`issue=<号>` 表示需求单所在仓库的 Issue（需求单链接未知时只比编号）；
 * `issue=<owner/repo>#<号>` 要仓库和编号都相同。
 */
export function issueLabelMatches(label: string | undefined, ticketIssueUrl: string | undefined, specUrl: string | undefined): boolean {
  if (!label) return false;
  const ticket = parseIssueUrl(ticketIssueUrl);
  if (!ticket) return false;
  const full = /^([^/\s#]+\/[^/\s#]+)#(\d+)$/.exec(label.trim());
  if (full) return full[1]!.toLowerCase() === ticket.repo && Number(full[2]) === ticket.number;
  if (!/^\d+$/.test(label.trim())) return false;
  if (Number(label) !== ticket.number) return false;
  const spec = parseIssueUrl(specUrl);
  return !spec || spec.repo === ticket.repo;
}

/** 主会话标签：`role=main`。需求键取 `need`，没有时取 `issue`（只认纯数字）。 */
export function needKeyOf(labels: Readonly<Record<string, string>> | undefined): string | null {
  const need = labels?.need?.trim();
  if (need && /^\d{1,9}$/.test(need)) return need;
  const issue = labels?.issue?.trim();
  if (issue && /^\d{1,9}$/.test(issue)) return issue;
  return null;
}

/**
 * 计算工单与会话的关联：显式关联（`sessions`）加上 `issue` 标签匹配的会话，减去显式解除的会话。
 * 主会话（`role=main` 或编号等于 `mainAgentId`）不参与。
 */
export function linkSessions(
  file: Pick<TaskOverviewNeedFile, 'tickets' | 'specUrl' | 'mainAgentId' | 'need'>,
  facts: readonly TaskOverviewSessionFacts[],
): { byTicket: Map<string, string[]>; unlinked: string[] } {
  const byTicket = new Map<string, string[]>();
  const linked = new Set<string>();
  const children = facts.filter(fact => fact.agentId !== file.mainAgentId && fact.labels.role !== 'main');
  for (const ticket of sortedTickets(file.tickets)) {
    const ids = new Set(ticket.sessions);
    for (const fact of children) if (issueLabelMatches(fact.labels.issue, ticket.issueUrl, file.specUrl)) ids.add(fact.agentId);
    for (const id of ticket.unlinked) ids.delete(id);
    const list = [...ids].filter(id => id !== file.mainAgentId);
    byTicket.set(ticket.key, list);
    list.forEach(id => linked.add(id));
  }
  const unlinked = children
    .filter(fact => !fact.archivedAt && needKeyOf({ need: fact.labels.need ?? '' }) === file.need && !linked.has(fact.agentId))
    .map(fact => fact.agentId);
  return { byTicket, unlinked };
}

export function sortedTickets(tickets: Readonly<Record<string, TicketRecord>>): TicketRecord[] {
  return Object.values(tickets).sort((a, b) => a.order - b.order || a.key.localeCompare(b.key));
}

export const PARENT_AGENT_LABEL = 'paseo.parent-agent-id';

/**
 * 被接替的会话，返回 被接替者 → 接替者（雏形第 4.2 节）：
 * 1. 主会话登记的 `replace` 交接，后登记的覆盖先登记的；
 * 2. 接替者的父会话标签 `paseo.parent-agent-id` 指向它，且两者关联同一个工单、接替者未归档。
 *    只认同一工单内的父子关系，避免子会话自己开的助手会话把它标成被接替。
 * 主会话登记优先。
 */
export function replacedMap(
  tickets: Readonly<Record<string, TicketRecord>>,
  links?: { byTicket: ReadonlyMap<string, readonly string[]>; facts: readonly Pick<TaskOverviewSessionFacts, 'agentId' | 'labels' | 'archivedAt'>[] },
): Map<string, string> {
  const result = new Map<string, string>();
  if (links) {
    const factsById = new Map(links.facts.map(fact => [fact.agentId, fact]));
    for (const ids of links.byTicket.values()) {
      const linked = new Set(ids);
      for (const id of ids) {
        const fact = factsById.get(id);
        const parent = fact?.labels[PARENT_AGENT_LABEL];
        if (!fact || fact.archivedAt || !parent || parent === id || !linked.has(parent)) continue;
        result.set(parent, id);
      }
    }
  }
  const records = Object.values(tickets).flatMap(ticket => ticket.handoffs).filter(record => record.kind === 'replace');
  records.sort((a, b) => a.at.localeCompare(b.at));
  for (const record of records) result.set(record.from, record.to);
  return result;
}

// ---------------------------------------------------------------------------
// 工单状态
// ---------------------------------------------------------------------------

/** 推导工单状态时用的会话信息。 */
export interface TicketSession {
  agentId: string;
  title: string;
  roleGroup: RoleGroup;
  state: SessionState;
  lifecycle: SessionLifecycle;
  pendingPermissions: number;
  pendingQuestions: number;
}

export interface TicketDerivation {
  status: TicketStatus;
  waitingKind: WaitingKind | null;
  waitingOn: string[];
  line: string | null;
  lineTone: TicketNode['lineTone'];
  why: string;
  whySource: 'auto' | 'root';
  /** 这条状态产生的卡点；没有时为 null。 */
  attention: { kind: AttentionKind; source: AttentionItem['source']; sessionId?: string } | null;
}

/**
 * 工单状态，按顺序取第一条成立的（雏形第 4.1 节）。只看生命周期为“活动”的会话。
 * 1 登记被阻塞 → 被阻塞；2 有待审批权限 → 被阻塞；3 登记等待 → 等待；4 有待答提问 → 等待（在等你）；
 * 5 登记完成 → 完成；6 有运行中的评审会话且没有运行中的实现会话 → 评审中；7 质量会话同理 → 验证中；
 * 8 有运行中的会话 → 进行中；9 有活动会话但都不在运行 → 等待（等主会话）；
 * 9a 关联会话的事实读不到 → 等待（等主会话）；9b 关联会话都已被接替或归档 → 等待（等主会话）；
 * 10 没有关联会话 → 未开始，上游有未完成的依赖时说明行「等依赖：…」（不计入卡点）。
 */
export function deriveTicketStatus(input: {
  ticket: Pick<TicketRecord, 'registered'>;
  sessions: readonly TicketSession[];
  /** 未完成的上游工单名称。 */
  openUpstream: readonly string[];
  /** 工单键 → 名称，用于说明行。 */
  titleOf: (key: string) => string;
  /** 有关联会话但都已被接替或归档。 */
  hasInactiveSessions: boolean;
  /** 关联了、但读不到事实的会话数（主机离线或会话已删除）。 */
  unknownSessions?: number;
}): TicketDerivation {
  const registered = input.ticket.registered;
  const active = input.sessions.filter(session => session.lifecycle === 'active');
  const base = { waitingKind: null, waitingOn: [], whySource: 'auto' as const, attention: null };

  if (registered?.state === 'blocked') {
    return { ...base, status: 'blocked', line: `需要你：${registered.blockedNeeds ?? '处理卡点'}`, lineTone: 'danger',
      why: registered.why || '主会话登记被阻塞', whySource: 'root', attention: { kind: 'need-you', source: 'registered' } };
  }
  const permission = active.find(session => session.pendingPermissions > 0);
  if (permission) {
    return { ...base, status: 'blocked', line: `需要你：批准${permission.title}的权限请求`, lineTone: 'danger',
      why: '关联会话有待审批的权限请求', attention: { kind: 'need-you', source: 'permission', sessionId: permission.agentId } };
  }
  if (registered?.state === 'waiting') {
    const kind = registered.waitingKind ?? 'root';
    const waitingOn = [...registered.waitingOn];
    const what = registered.waitingFor ?? '';
    const line = kind === 'user'
      ? `在等你：${what}`
      : waitingOn.length ? `等 ${waitingOn.map(input.titleOf).join('、')}：${what}` : `${WAITING_KIND_LABELS[kind]}：${what}`;
    return { ...base, status: 'waiting', waitingKind: kind, waitingOn, line, lineTone: kind === 'user' ? 'warn' : 'wait',
      why: registered.why || `主会话登记：${what}`, whySource: 'root',
      attention: kind === 'user' ? { kind: 'waiting-you', source: 'registered' } : null };
  }
  const question = active.find(session => session.pendingQuestions > 0);
  if (question) {
    return { ...base, status: 'waiting', waitingKind: 'user', line: `在等你：回答${question.title}的提问`, lineTone: 'warn',
      why: '关联会话有待答提问', attention: { kind: 'waiting-you', source: 'question', sessionId: question.agentId } };
  }
  if (registered?.state === 'done') {
    return { ...base, status: 'done', line: null, lineTone: null, why: registered.why || '主会话验收后登记完成', whySource: 'root' };
  }
  const running = active.filter(session => isRunningState(session.state));
  const runningImpl = running.some(session => session.roleGroup === 'impl');
  if (!runningImpl && running.some(session => session.roleGroup === 'review')) {
    return { ...base, status: 'reviewing', line: null, lineTone: 'run', why: '评审会话运行中，没有实现会话在运行' };
  }
  if (!runningImpl && running.some(session => session.roleGroup === 'quality')) {
    return { ...base, status: 'verifying', line: null, lineTone: 'run', why: '质量会话运行中，没有实现会话在运行' };
  }
  if (running.length > 0) {
    const stuck = running.every(session => session.state === 'stuck');
    return { ...base, status: 'doing', line: null, lineTone: 'run', why: stuck ? '关联会话在运行，但很久没有活动' : '实现会话运行中' };
  }
  if (active.length > 0) {
    return { ...base, status: 'waiting', waitingKind: 'root', line: '等主会话：子会话已结束本轮', lineTone: 'wait', why: '关联会话都已空闲' };
  }
  if ((input.unknownSessions ?? 0) > 0) {
    return { ...base, status: 'waiting', waitingKind: 'root', line: '等主会话：关联会话的状态暂时读不到', lineTone: 'wait', why: '关联会话所在主机离线，或会话已删除' };
  }
  if (input.hasInactiveSessions) {
    return { ...base, status: 'waiting', waitingKind: 'root', line: '等主会话：关联会话都已结束', lineTone: 'wait', why: '关联会话都已被接替或归档' };
  }
  return { ...base, status: 'todo',
    line: input.openUpstream.length ? `等依赖：${input.openUpstream.join('、')}` : null,
    lineTone: input.openUpstream.length ? 'todo' : null,
    why: '还没有会话开始做这个任务' };
}

/** 状态牌的色调。 */
export function ticketTone(status: TicketStatus, waitingKind: WaitingKind | null): Tone {
  if (status === 'blocked') return 'danger';
  if (status === 'waiting') return waitingKind === 'user' ? 'warn' : 'wait';
  if (status === 'done') return 'done';
  if (status === 'todo') return 'todo';
  return 'accent';
}

/** 网格排序：卡点、进行中（含评审中、验证中）、等待、未开始、完成。 */
export function freeRank(node: Pick<TicketNode, 'status' | 'problem'>): number {
  if (node.problem === 'need-you' || node.problem === 'waiting-you' || node.problem === 'looping') return 0;
  if (node.status === 'doing' || node.status === 'reviewing' || node.status === 'verifying') return 1;
  if (node.status === 'waiting') return 2;
  if (node.status === 'todo') return 3;
  return 4;
}

// ---------------------------------------------------------------------------
// 卡点汇总
// ---------------------------------------------------------------------------

/** 卡点汇总：标题栏数字为「需要你」加「在等你」。兜圈子（含疑似）单独计数，不计入数字。 */
export function summarizeAttention(items: readonly AttentionItem[]): AttentionSummary {
  const count = (kind: AttentionKind) => items.filter(item => item.kind === kind).length;
  const needYou = count('need-you');
  const waitingYou = count('waiting-you');
  const order: Record<AttentionKind, number> = { 'need-you': 0, 'waiting-you': 1, looping: 2, suspect: 3 };
  return {
    needYou,
    waitingYou,
    looping: count('looping') + count('suspect'),
    badge: needYou + waitingYou,
    items: [...items].sort((a, b) => order[a.kind] - order[b.kind] || a.key.localeCompare(b.key)),
  };
}

/** 人工待办（工单 5）要接入的卡点：主会话登记的「需要你」。权限和提问已由插件人工待办覆盖。 */
export function registeredNeedYou(summary: AttentionSummary): AttentionItem[] {
  return summary.items.filter(item => item.kind === 'need-you' && item.source === 'registered');
}

// ---------------------------------------------------------------------------
// 视图
// ---------------------------------------------------------------------------

export interface BuildViewInput {
  file: TaskOverviewNeedFile;
  /** 主会话工作区的当前名称，用来解析阶段。 */
  workspaceTitle: string | null;
  /** 两台主机采集到的会话事实；可以包含与本需求无关的会话，会被过滤。 */
  facts: readonly TaskOverviewSessionFacts[];
  /** 主机编号 → 读不到事实的原因，用于子会话卡片的说明。 */
  factsNotes?: ReadonlyMap<string, string>;
  /** 合并请求链接 → 事实。 */
  prs?: ReadonlyMap<string, PrFacts>;
  hosts: readonly HostState[];
  thresholds: TaskOverviewThresholds;
  nowMs: number;
}

/** 把需求文件和会话事实推导成界面视图。 */
export function buildTaskOverviewView(input: BuildViewInput): TaskOverviewView {
  const { file, thresholds, nowMs } = input;
  const tickets = sortedTickets(file.tickets);
  const titleOf = (key: string) => file.tickets[key]?.title ?? key;
  const factsById = new Map(input.facts.map(fact => [fact.agentId, fact]));
  const { byTicket, unlinked } = linkSessions(file, input.facts);
  const replaced = replacedMap(file.tickets, { byTicket, facts: input.facts });

  // 会话卡片
  const ticketsOfSession = new Map<string, string[]>();
  for (const [key, ids] of byTicket) for (const id of ids) ticketsOfSession.set(id, [...(ticketsOfSession.get(id) ?? []), key]);
  const cardIds = [...new Set([...[...byTicket.values()].flat(), ...unlinked])];
  const cards = new Map<string, SessionCard>();
  for (const id of cardIds) {
    const fact = factsById.get(id);
    if (!fact) continue;
    cards.set(id, sessionCard(fact, {
      tickets: ticketsOfSession.get(id) ?? [],
      replacedBy: replaced.get(id) ?? null,
      mark: file.loopMarks[id],
      note: input.factsNotes?.get(fact.hostId) ?? null,
      thresholds,
      nowMs,
    }));
  }

  // 工单推导：先推不依赖上游完成情况的部分，再补“等依赖”说明。
  const attention: AttentionItem[] = [];
  const derived = new Map<string, TicketDerivation>();
  const pending = (key: string) => (derived.get(key)?.status ?? 'todo') !== 'done';
  const order = topoOrder(tickets);
  for (const ticket of order) {
    const ids = byTicket.get(ticket.key) ?? [];
    const sessions: TicketSession[] = ids.flatMap(id => {
      const card = cards.get(id);
      return card ? [{ agentId: id, title: card.title, roleGroup: card.roleGroup, state: card.state, lifecycle: card.lifecycle,
        pendingPermissions: card.pendingPermissions, pendingQuestions: card.pendingQuestions }] : [];
    });
    const upstream = ticket.dependsOn.filter(dep => file.tickets[dep] && dep !== ticket.key && pending(dep)).map(titleOf);
    derived.set(ticket.key, deriveTicketStatus({
      ticket,
      sessions,
      openUpstream: upstream,
      titleOf,
      hasInactiveSessions: sessions.some(session => session.lifecycle !== 'active'),
      unknownSessions: ids.filter(id => !cards.has(id)).length,
    }));
  }

  const keys = new Set(tickets.map(ticket => ticket.key));
  const waitedBy = waitedByMap(
    tickets.flatMap(ticket => {
      const d = derived.get(ticket.key)!;
      return d.status === 'waiting' ? [{ key: ticket.key, waitingOn: d.waitingOn }] : [];
    }),
    keys,
  );
  const layout = layoutDependencies(tickets.map(ticket => ({ key: ticket.key, dependsOn: ticket.dependsOn, order: ticket.order })));
  const dependents = new Map<string, string[]>();
  for (const edge of layout.edges) dependents.set(edge.from, [...(dependents.get(edge.from) ?? []), edge.to]);

  const nodes: TicketNode[] = tickets.map(ticket => {
    const d = derived.get(ticket.key)!;
    const ids = byTicket.get(ticket.key) ?? [];
    const activeCards = ids.map(id => cards.get(id)).filter((card): card is SessionCard => !!card && card.lifecycle === 'active');
    const loop = activeCards.map(card => card.loop).find(value => value?.level === 'looping')
      ?? activeCards.map(card => card.loop).find(value => !!value) ?? null;
    let label = d.status === 'waiting' && d.waitingKind ? WAITING_KIND_LABELS[d.waitingKind] : TICKET_STATUS_LABELS[d.status];
    let tone = ticketTone(d.status, d.waitingKind);
    let line = d.line;
    let lineTone = d.lineTone;
    let problem: AttentionKind | null = d.attention?.kind ?? null;
    // 兜圈子只在没有更高优先的卡点时改写状态牌：被阻塞、完成、在等你回答时保持原样，兜圈子留在 `loop` 作为次要标记。
    const waitingYou = d.status === 'waiting' && d.waitingKind === 'user';
    if (loop && d.status !== 'blocked' && d.status !== 'done' && !waitingYou) {
      label = loop.level === 'looping' ? '兜圈子' : '疑似兜圈子';
      tone = loop.level === 'looping' ? 'danger' : 'warn';
      line = `${label}：${loop.problem}`;
      lineTone = tone === 'danger' ? 'danger' : 'warn';
      problem = problem ?? (loop.level === 'looping' ? 'looping' : 'suspect');
    }
    if (!line && lineTone === 'run') {
      const running = activeCards.find(card => isRunningState(card.state));
      line = running?.now?.text ?? null;
    }
    if (d.attention) {
      attention.push({
        key: `${d.attention.kind}:${ticket.key}:${d.attention.sessionId ?? 'root'}`,
        kind: d.attention.kind, source: d.attention.source, ticket: ticket.key, ticketTitle: ticket.title,
        ...(d.attention.sessionId ? { sessionId: d.attention.sessionId, hostId: factsById.get(d.attention.sessionId)?.hostId } : {}),
        text: d.line ?? '',
      });
    }
    if (loop && d.status !== 'done') {
      const owner = activeCards.find(card => card.loop === loop);
      attention.push({
        key: `${loop.level === 'looping' ? 'looping' : 'suspect'}:${ticket.key}:${owner?.agentId ?? ''}`,
        kind: loop.level === 'looping' ? 'looping' : 'suspect', source: loop.source === 'registered' ? 'registered' : 'signal',
        ticket: ticket.key, ticketTitle: ticket.title,
        ...(owner ? { sessionId: owner.agentId, hostId: owner.hostId } : {}),
        text: `${loop.level === 'looping' ? '兜圈子' : '疑似兜圈子'}：${loop.problem}`,
      });
    }
    let todoDone = 0;
    let todoTotal = 0;
    for (const card of activeCards) { todoDone += card.todo?.done ?? 0; todoTotal += card.todo?.total ?? 0; }
    const waiters = waitedBy.get(ticket.key) ?? [];
    const free = layout.free.includes(ticket.key);
    const sessionOrder = [...ids].sort((a, b) => Number(cards.get(a)?.lifecycle !== 'active') - Number(cards.get(b)?.lifecycle !== 'active'));
    return {
      key: ticket.key,
      title: ticket.title,
      summary: ticket.summary ?? null,
      repo: ticket.repo ?? null,
      issueUrl: ticket.issueUrl ?? null,
      prUrl: ticket.prUrl ?? null,
      pr: ticket.prUrl ? input.prs?.get(ticket.prUrl) ?? null : null,
      status: d.status,
      label,
      tone,
      line,
      lineTone,
      why: d.why,
      whySource: d.whySource,
      waitingKind: d.waitingKind,
      waitingOn: d.waitingOn,
      dependsOn: ticket.dependsOn.filter(dep => keys.has(dep)),
      dependents: dependents.get(ticket.key) ?? [],
      waitedBy: waiters,
      gold: waiters.length >= GOLD_WAITERS,
      layer: free ? null : layout.layerOf.get(ticket.key) ?? null,
      position: free ? 0 : layout.positionOf.get(ticket.key) ?? 0,
      free,
      progress: todoTotal > 0 ? { done: todoDone, total: todoTotal } : null,
      loop,
      problem,
      acceptance: ticket.acceptance,
      handoffs: ticket.handoffs,
      sessions: sessionOrder,
    };
  });

  const nodeByKey = new Map(nodes.map(node => [node.key, node]));
  const freeSorted = [...layout.free].sort((a, b) => freeRank(nodeByKey.get(a)!) - freeRank(nodeByKey.get(b)!)
    || file.tickets[a]!.order - file.tickets[b]!.order);
  freeSorted.forEach((key, index) => { nodeByKey.get(key)!.position = index; });

  const counts = Object.fromEntries(TICKET_STATUSES.map(status => [status, 0])) as Record<TicketStatus, number>;
  for (const node of nodes) counts[node.status] += 1;
  let todoDone = 0;
  let todoTotal = 0;
  for (const node of nodes) { todoDone += node.progress?.done ?? 0; todoTotal += node.progress?.total ?? 0; }

  const waitEdges = nodes.flatMap(node => node.status === 'waiting'
    ? node.waitingOn.filter(target => keys.has(target) && target !== node.key).map(target => ({ from: node.key, to: target })) : []);

  const partial = input.hosts.some(host => host.state !== 'ok');
  return {
    status: 'ok',
    message: null,
    workspaceId: file.workspaceId,
    need: { key: file.need, title: file.title, summary: file.summary ?? null, specUrl: file.specUrl ?? null, ledgerUrl: file.ledgerUrl ?? null },
    hostId: file.hostId,
    mainAgentId: file.mainAgentId,
    revision: file.revision,
    collectedAt: new Date(nowMs).toISOString(),
    hosts: [...input.hosts],
    partial,
    progress: {
      doneTickets: counts.done,
      totalTickets: nodes.length,
      todoDone,
      todoTotal,
      percent: todoTotal > 0 ? Math.round(todoDone / todoTotal * 100) : null,
    },
    stages: buildStageBar({ title: input.workspaceTitle, need: file.need, lastStage: file.lastStage, rework: file.rework, repoStages: file.repoStages }),
    counts,
    attention: summarizeAttention(attention),
    graph: { layers: layout.layers, free: freeSorted, edges: layout.edges, waitEdges },
    tickets: nodes,
    sessions: [...cards.values()],
    unlinked,
    events: [...file.events].sort((a, b) => b.at.localeCompare(a.at)).slice(0, TASK_OVERVIEW_LIMITS.viewEvents),
  };
}

/** 主会话工作区之外、没有登记或出错时的空视图。 */
export function emptyTaskOverviewView(input: {
  workspaceId: string;
  status: Exclude<TaskOverviewView['status'], 'ok'>;
  message: string;
  nowMs: number;
  need?: TaskOverviewView['need'];
  hosts?: HostState[];
}): TaskOverviewView {
  return {
    status: input.status,
    message: input.message,
    workspaceId: input.workspaceId,
    need: input.need ?? null,
    hostId: null,
    mainAgentId: null,
    revision: 0,
    collectedAt: new Date(input.nowMs).toISOString(),
    hosts: input.hosts ?? [],
    partial: false,
    progress: { doneTickets: 0, totalTickets: 0, todoDone: 0, todoTotal: 0, percent: null },
    stages: { items: [], current: null, paused: false, problem: null, repos: [] },
    counts: Object.fromEntries(TICKET_STATUSES.map(status => [status, 0])) as Record<TicketStatus, number>,
    attention: { needYou: 0, waitingYou: 0, looping: 0, badge: 0, items: [] },
    graph: { layers: [], free: [], edges: [], waitEdges: [] },
    tickets: [],
    sessions: [],
    unlinked: [],
    events: [],
  };
}

function sessionCard(fact: TaskOverviewSessionFacts, input: {
  tickets: string[];
  replacedBy: string | null;
  mark: LoopMark | undefined;
  note: string | null;
  thresholds: TaskOverviewThresholds;
  nowMs: number;
}): SessionCard {
  const role = fact.labels.role ?? null;
  const items = fact.todo?.items ?? [];
  const done = items.filter(item => item.status === 'completed').length;
  return {
    agentId: fact.agentId,
    hostId: fact.hostId,
    title: sessionTitle(fact),
    role,
    roleLabel: roleLabelOf(role),
    roleGroup: roleGroupOf(role),
    provider: fact.provider,
    model: fact.model,
    state: sessionState(fact, input.thresholds, input.nowMs),
    lifecycle: sessionLifecycle(fact, input.replacedBy),
    replacedBy: input.replacedBy,
    lastActivityAt: fact.lastActivityAt,
    now: nowDoing(fact),
    todo: fact.todo ? { items, done, total: items.length } : null,
    todoNote: fact.todo ? null : '这个会话没有待办清单',
    loop: loopState(fact, input.mark, input.thresholds, input.nowMs),
    context: contextLevel(fact, input.thresholds, input.nowMs),
    pendingPermissions: fact.pendingPermissions.length,
    pendingQuestions: fact.pendingQuestions.length,
    tickets: input.tickets,
    factsNote: input.note,
  };
}

/** 上游在前的工单顺序；有环时剩余工单按登记顺序排在最后。 */
function topoOrder(tickets: readonly TicketRecord[]): TicketRecord[] {
  const byKey = new Map(tickets.map(ticket => [ticket.key, ticket]));
  const result: TicketRecord[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (ticket: TicketRecord) => {
    if (state.has(ticket.key)) return;
    state.set(ticket.key, 'visiting');
    for (const dep of ticket.dependsOn) {
      const upstream = byKey.get(dep);
      if (upstream && upstream.key !== ticket.key) visit(upstream);
    }
    state.set(ticket.key, 'done');
    result.push(ticket);
  };
  tickets.forEach(visit);
  return result;
}
