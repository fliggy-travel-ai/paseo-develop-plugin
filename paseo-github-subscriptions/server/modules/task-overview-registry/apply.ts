import {
  TASK_OVERVIEW_LIMITS,
  TASK_OVERVIEW_NEED_FILE_VERSION,
  type RegisterInput,
  type TaskOverviewEvent,
  type TaskOverviewNeedFile,
  type TicketRecord,
  type UpdateInput,
} from '../../../shared/task-overview.ts';
import { checkDependencies, describeDependencyProblems } from '../../../shared/task-overview-graph.ts';
import { acceptanceEvent, appendEvents, reworkEvent, topologyEvent } from '../../../shared/task-overview-events.ts';

/**
 * 会话工具写入需求文件的纯函数。时间、调用方和主机由调用方传入。
 * 拒绝时抛 `ToolRejection`，调用方不写盘，把 `message` 原样返回给主会话。
 *
 * `revision` 只在主会话的工具写入时加 1；插件推导写入的事件、`lastStage` 和
 * `explorerDefaults` 不改 `revision`，避免后台推导让主会话的 `baseRevision` 失效。
 */
export class ToolRejection extends Error {}

export interface WriteContext {
  need: string;
  /** 调用方会话编号。 */
  agentId: string;
  /** 调用方所在工作区。 */
  workspaceId: string | null;
  /** 本机 serverId。 */
  hostId: string;
  at: string;
}

const uniq = (values: readonly string[]) => [...new Set(values)];

function emptyFile(context: WriteContext, input: RegisterInput): TaskOverviewNeedFile {
  if (!context.workspaceId) throw new ToolRejection('读不到调用方所在的工作区，不能登记任务概览');
  return {
    version: TASK_OVERVIEW_NEED_FILE_VERSION,
    need: context.need,
    revision: 0,
    createdAt: context.at,
    updatedAt: context.at,
    title: input.title,
    hostId: context.hostId,
    workspaceId: context.workspaceId,
    mainAgentId: context.agentId,
    lastStage: null,
    repoStages: {},
    rework: [],
    tickets: {},
    loopMarks: {},
    alerts: {},
    recentOps: [],
    events: [],
    explorerDefaults: {},
    closedAt: null,
  };
}

/** 一句话概览：版本冲突时返回给主会话，帮助它重读后重试。 */
export function briefSummary(file: TaskOverviewNeedFile): string {
  const tickets = Object.values(file.tickets);
  const registered = tickets.filter(ticket => ticket.registered).map(ticket => `${ticket.key}=${ticket.registered!.state}`);
  return `需求「${file.title}」当前版本 ${file.revision}，工单 ${tickets.length} 项${registered.length ? `，已登记状态：${registered.join('、')}` : ''}`;
}

function checkRevision(file: TaskOverviewNeedFile | null, baseRevision: number | undefined) {
  if (baseRevision === undefined) return;
  const current = file?.revision ?? 0;
  if (current !== baseRevision) {
    throw new ToolRejection(`版本冲突：你带的 baseRevision 是 ${baseRevision}，当前版本是 ${current}。${file ? briefSummary(file) : '需求还没有登记'}。请用 task_overview_get 重读后重试。`);
  }
}

function owner(file: TaskOverviewNeedFile, context: WriteContext): TaskOverviewNeedFile {
  return {
    ...file,
    mainAgentId: context.agentId,
    hostId: context.hostId,
    ...(context.workspaceId ? { workspaceId: context.workspaceId } : {}),
    updatedAt: context.at,
  };
}

export interface RegisterOutcome {
  file: TaskOverviewNeedFile;
  added: number;
  removed: number;
  /** removeMissing 时因仍有活动会话关联而保留的工单。 */
  kept: string[];
}

/**
 * 登记拓扑。按 `key` 新增或更新；`removeMissing` 时删除列表外、没有活动会话关联的工单。
 * `activeLinked` 判断一个工单是否仍有活动会话关联（调用方用会话事实计算）。
 */
export function applyRegister(current: TaskOverviewNeedFile | null, input: RegisterInput, context: WriteContext, activeLinked: (key: string) => boolean): RegisterOutcome {
  checkRevision(current, input.baseRevision);
  const base = current ?? emptyFile(context, input);
  const tickets: Record<string, TicketRecord> = { ...base.tickets };
  let nextOrder = Math.max(-1, ...Object.values(tickets).map(ticket => ticket.order)) + 1;
  let added = 0;
  for (const entry of input.tickets) {
    const old = tickets[entry.key];
    if (!old) added += 1;
    const record: TicketRecord = {
      key: entry.key,
      title: entry.title,
      order: old?.order ?? nextOrder++,
      dependsOn: uniq(entry.dependsOn),
      sessions: uniq([...(old?.sessions ?? []), ...(entry.sessions ?? [])]),
      unlinked: (old?.unlinked ?? []).filter(id => !(entry.sessions ?? []).includes(id)),
      registered: old?.registered ?? null,
      acceptance: old?.acceptance ?? [],
      handoffs: old?.handoffs ?? [],
    };
    const summary = entry.summary ?? old?.summary;
    const repo = entry.repo ?? old?.repo;
    const issueUrl = entry.issueUrl ?? old?.issueUrl;
    const prUrl = entry.prUrl ?? old?.prUrl;
    if (summary !== undefined) record.summary = summary;
    if (repo !== undefined) record.repo = repo;
    if (issueUrl !== undefined) record.issueUrl = issueUrl;
    if (prUrl !== undefined) record.prUrl = prUrl;
    tickets[entry.key] = record;
  }
  let removed = 0;
  const kept: string[] = [];
  if (input.removeMissing) {
    const listed = new Set(input.tickets.map(ticket => ticket.key));
    for (const key of Object.keys(tickets)) {
      if (listed.has(key)) continue;
      if (activeLinked(key)) { kept.push(key); continue; }
      delete tickets[key];
      removed += 1;
    }
  }
  const all = Object.values(tickets);
  if (all.length > TASK_OVERVIEW_LIMITS.tickets) throw new ToolRejection(`工单总数 ${all.length} 超过上限 ${TASK_OVERVIEW_LIMITS.tickets}`);
  const problems = checkDependencies(all.map(ticket => ({ key: ticket.key, dependsOn: ticket.dependsOn, order: ticket.order })));
  if (problems.length) {
    throw new ToolRejection(`依赖有错，整批未登记：${describeDependencyProblems(problems, key => tickets[key]?.title ?? key)}`);
  }
  const file: TaskOverviewNeedFile = {
    ...owner(base, context),
    title: input.title,
    revision: (current?.revision ?? 0) + 1,
    tickets,
    events: appendEvents(base.events, [topologyEvent({ at: context.at, added, removed, total: all.length, by: context.agentId })]),
  };
  if (input.summary !== undefined) file.summary = input.summary;
  if (input.specUrl !== undefined) file.specUrl = input.specUrl;
  if (input.ledgerUrl !== undefined) file.ledgerUrl = input.ledgerUrl;
  return { file, added, removed, kept };
}

export interface UpdateOutcome {
  file: TaskOverviewNeedFile;
  /** 返回给主会话的结果文字，也存进去重记录。 */
  result: string;
  /** true 表示 opId 重复，直接返回上次结果，没有写入。 */
  duplicate: boolean;
}

/** 登记一批状态变化。工单键不存在时整批拒绝。 */
export function applyUpdate(current: TaskOverviewNeedFile | null, input: UpdateInput, context: WriteContext): UpdateOutcome {
  if (!current) throw new ToolRejection(`需求 ${context.need} 还没有登记，请先调用 task_overview_register 登记拓扑`);
  if (input.opId) {
    const seen = current.recentOps.find(op => op.opId === input.opId);
    if (seen) return { file: current, result: seen.result, duplicate: true };
  }
  checkRevision(current, input.baseRevision);
  const tickets: Record<string, TicketRecord> = structuredClone(current.tickets);
  const file: TaskOverviewNeedFile = { ...owner(current, context), tickets, repoStages: structuredClone(current.repoStages), rework: [...current.rework], loopMarks: { ...current.loopMarks } };
  const events: TaskOverviewEvent[] = [];
  const by = context.agentId;
  const at = context.at;
  const ticketOf = (key: string, index: number): TicketRecord => {
    const ticket = tickets[key];
    if (!ticket) throw new ToolRejection(`第 ${index + 1} 项：工单键 ${key} 不存在，整批未登记`);
    return ticket;
  };
  input.changes.forEach((change, index) => {
    switch (change.op) {
      case 'ticket.state': {
        const ticket = ticketOf(change.ticket, index);
        if (change.state === 'auto') { ticket.registered = null; break; }
        const waitingOn = uniq(change.waitingOn ?? []);
        for (const key of waitingOn) {
          if (!tickets[key]) throw new ToolRejection(`第 ${index + 1} 项：等待的工单键 ${key} 不存在，整批未登记`);
          if (key === change.ticket) throw new ToolRejection(`第 ${index + 1} 项：工单不能等待自己`);
        }
        ticket.registered = {
          state: change.state,
          ...(change.blockedNeeds ? { blockedNeeds: change.blockedNeeds } : {}),
          ...(change.waitingKind ? { waitingKind: change.waitingKind } : {}),
          ...(change.waitingFor ? { waitingFor: change.waitingFor } : {}),
          waitingOn,
          ...(change.why ? { why: change.why } : {}),
          at,
          by,
        };
        break;
      }
      case 'ticket.link': {
        const ticket = ticketOf(change.ticket, index);
        ticket.sessions = uniq([...ticket.sessions, change.sessionId]);
        ticket.unlinked = ticket.unlinked.filter(id => id !== change.sessionId);
        break;
      }
      case 'ticket.unlink': {
        const ticket = ticketOf(change.ticket, index);
        ticket.sessions = ticket.sessions.filter(id => id !== change.sessionId);
        ticket.unlinked = uniq([...ticket.unlinked, change.sessionId]);
        break;
      }
      case 'ticket.pr':
        ticketOf(change.ticket, index).prUrl = change.prUrl;
        break;
      case 'handoff': {
        const ticket = ticketOf(change.ticket, index);
        ticket.handoffs = [...ticket.handoffs, { from: change.from, to: change.to, kind: change.kind, ...(change.note ? { note: change.note } : {}), at }];
        ticket.sessions = uniq([...ticket.sessions, change.to]);
        ticket.unlinked = ticket.unlinked.filter(id => id !== change.to);
        break;
      }
      case 'acceptance': {
        const ticket = ticketOf(change.ticket, index);
        const round = {
          round: change.round, result: change.result, evidence: change.evidence, at,
          ...(change.sessionId ? { sessionId: change.sessionId } : {}),
          ...(change.reason ? { reason: change.reason } : {}),
        };
        ticket.acceptance = [...ticket.acceptance.filter(item => item.round !== change.round), round].sort((a, b) => a.round - b.round);
        events.push(acceptanceEvent({ at, ticket: ticket.key, title: ticket.title, round: change.round, result: change.result, ...(change.reason ? { reason: change.reason } : {}), by, seq: index }));
        break;
      }
      case 'stage': {
        const phases = { ...(file.repoStages[change.repo] ?? {}) };
        phases[change.phase] = { status: change.status, at, ...(change.note ? { note: change.note } : {}), ...(change.url ? { url: change.url } : {}) };
        file.repoStages[change.repo] = phases;
        break;
      }
      case 'rework':
        file.rework.push({ from: change.from, to: change.to, note: change.note, at, by });
        events.push(reworkEvent({ at, from: change.from, to: change.to, note: change.note, by, seq: index }));
        break;
      case 'loop':
        file.loopMarks[change.sessionId] = { level: change.level, at, by, ...(change.problem ? { problem: change.problem } : {}) };
        break;
    }
  });
  file.revision = current.revision + 1;
  const result = `已登记 ${input.changes.length} 项变化，当前版本 ${file.revision}`;
  file.events = appendEvents(current.events, events);
  if (input.opId) {
    file.recentOps = [...current.recentOps, { opId: input.opId, at, revision: file.revision, result }].slice(-TASK_OVERVIEW_LIMITS.recentOps);
  }
  return { file, result, duplicate: false };
}
