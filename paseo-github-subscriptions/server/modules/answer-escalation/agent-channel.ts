import { createPaseoApi } from '@getpaseo/client';
import type { SharedDaemon } from '../../core/daemon.ts';
import type { Notice } from '../../notify/engine.ts';
import { connectRegisteredHost } from '../../notify/peer.ts';
import type { EscalationTarget } from './config.ts';
import { buildAskedExtra } from './webhook.ts';

/**
 * 升级通知的“幕僚长会话”通道：在目标主机上找带工作区标签的工作区中、会话标签全部匹配的未归档会话，
 * 多个取最近活动的，用 Paseo 排队发送（不打断正在进行的一轮）。每次投递时现查，接班换会话后自动跟上。
 */
export interface TargetWorkspace { id: string; labels?: readonly string[] | null; archivedAt?: string | null }
export interface TargetAgent { id: string; workspaceId?: string | null; labels?: Record<string, string> | null; archivedAt?: string | null; updatedAt?: string | null; title?: string | null }

/** 目标主机上的读写接口。本机用共享连接，另一台主机经已登记主机通道。 */
export interface AgentChannelHost {
  workspaces(): Promise<TargetWorkspace[]>;
  /** 按会话标签过滤的未归档会话。 */
  agents(labels: Record<string, string>): Promise<TargetAgent[]>;
  send(agentId: string, text: string, messageId: string): Promise<void>;
  close?(): Promise<void>;
}

export interface AgentChannelDeps {
  target: EscalationTarget;
  /** 打开目标主机；serverId 不写表示本机。连不上时抛错。 */
  open(serverId: string | undefined): Promise<AgentChannelHost>;
  /** 来源会话的需求号（会话标签 need 或 issue）。 */
  needOf?(agentId: string): string | null;
}

export interface AgentDelivery { agentId: string; serverId: string | null; title: string | null }

/** 投递失败。agentFailure 计入连续失败告警；unknown 表示结果未知（可能已送达），不能重发。 */
export class AgentChannelError extends Error {
  readonly agentFailure: 'target-missing' | 'send-failed';
  readonly unknown: boolean;
  constructor(message: string, agentFailure: 'target-missing' | 'send-failed', unknown = false) {
    super(message);
    this.agentFailure = agentFailure;
    this.unknown = unknown;
  }
}

export function pickTarget(target: Pick<EscalationTarget, 'workspaceLabel' | 'agentLabels'>, workspaces: TargetWorkspace[], agents: TargetAgent[]): TargetAgent | null {
  const labeled = new Set(workspaces.filter(w => !w.archivedAt && w.labels?.includes(target.workspaceLabel)).map(w => w.id));
  const matches = agents.filter(a => !a.archivedAt && a.workspaceId && labeled.has(a.workspaceId)
    && Object.entries(target.agentLabels).every(([key, value]) => a.labels?.[key] === value));
  matches.sort((left, right) => (right.updatedAt ?? '').localeCompare(left.updatedAt ?? ''));
  return matches[0] ?? null;
}

const EVENT_NAMES: Record<string, string> = {
  asked: '提问', error: '错误', new_project: '新项目', new_workspace: '新工作区', test: '测试',
  main_finalized: '主会话收尾', main_migration_planned: '主会话换号计划', main_migrated: '主会话换号', lb_exception: '换号异常', capacity: '容量',
};
const clip = (text: string, max = 120) => { const flat = text.replace(/\s+/g, ' ').trim(); return flat.length > max ? `${flat.slice(0, max)}…` : flat; };

function memberLine(notice: Notice, needOf?: (agentId: string) => string | null): string {
  const parts = [EVENT_NAMES[notice.event] ?? notice.event];
  // 收尾、容量、换号等自动化事件没有来源会话。
  if (notice.agentId || notice.title) parts.push(`来源：${notice.title || '未命名会话'}`);
  const need = notice.agentId ? needOf?.(notice.agentId) : null;
  if (need) parts.push(`需求 #${need}`);
  if (notice.machine) parts.push(`主机 ${notice.machine}`);
  const reason = (notice.data as { reason?: unknown } | null)?.reason;
  if (typeof reason === 'string' && reason) parts.push(`原因：${reason}`);
  const text = notice.questionSummary?.text;
  if (text) parts.push(clip(text));
  return parts.join(' · ');
}

const ERROR_SUMMARY_MAX = 500;
const KEPT_EXTRA = ['needId', 'serverId', 'workspaceTitle', 'requestId', 'answerVia', 'audience', 'presence'] as const;

type Prompt = { question?: unknown; header?: unknown; answerKey?: unknown; multiSelect?: unknown; options?: Array<{ label?: unknown; description?: unknown; recommended?: unknown }> };
/** 每道题只留一份问题、选项和（与问题不同时的）answerKey。 */
function compactPrompt(prompt: Prompt): Record<string, unknown> {
  return {
    question: prompt.question,
    ...(typeof prompt.header === 'string' && prompt.header ? { header: prompt.header } : {}),
    ...(typeof prompt.answerKey === 'string' && prompt.answerKey !== prompt.question ? { answerKey: prompt.answerKey } : {}),
    ...(prompt.multiSelect ? { multiSelect: true } : {}),
    options: (prompt.options ?? []).map(option => ({
      label: option.label,
      ...(typeof option.description === 'string' && option.description ? { description: option.description } : {}),
      ...(option.recommended ? { recommended: true } : {}),
    })),
  };
}

/** 出错事件的错误摘要：轮次失败的错误原文，或会话状态变化；截断到约 500 字。 */
function errorSummary(data: unknown): string | null {
  const d = (data && typeof data === 'object' ? data : {}) as { outcome?: { error?: { message?: unknown } }; previous?: unknown; status?: unknown };
  const text = typeof d.outcome?.error?.message === 'string' ? d.outcome.error.message
    : typeof d.status === 'string' ? `会话状态：${typeof d.previous === 'string' ? `${d.previous} → ` : ''}${d.status}` : null;
  return text ? clip(text, ERROR_SUMMARY_MAX) : null;
}

/**
 * 幕僚长通道的精简负载（webhook 负载不变）。提问只留一份问题和选项；出错事件留错误摘要；
 * 收尾、换号、新项目等其他事件的数据本来就小，原样放在 detail 中。合并通知的成员同样精简。
 */
export function compactPayload(notice: Notice): Record<string, unknown> {
  const asked = notice.event === 'asked' ? buildAskedExtra(notice) : undefined;
  const extra = { ...(asked ?? {}), ...(notice.extra ?? {}) } as Record<string, unknown>;
  const out: Record<string, unknown> = { schemaVersion: 1, id: notice.id, event: notice.event, agentId: notice.agentId || null, at: notice.at };
  for (const key of KEPT_EXTRA) if (extra[key] !== undefined && extra[key] !== null) out[key] = extra[key];
  if (Array.isArray(extra.prompts) && extra.prompts.length) out.prompts = (extra.prompts as Prompt[]).map(compactPrompt);
  out.correlationKey = typeof extra.correlationKey === 'string' ? extra.correlationKey : notice.key;
  if (notice.event === 'error') { const error = errorSummary(notice.data); if (error) out.error = error; }
  else if (notice.event !== 'asked' && notice.data && typeof notice.data === 'object') out.detail = notice.data;
  if (notice.events?.length) out.events = notice.events.map(compactPayload);
  return out;
}

/** 第一行中文摘要，之后是精简的结构化负载。 */
export function agentMessage(notice: Notice, needOf?: (agentId: string) => string | null): string {
  const members = notice.events?.length ? notice.events : [notice];
  let summary: string;
  if (members.length === 1) summary = `【升级通知】${memberLine(members[0]!, needOf)}`;
  else {
    const counts = new Map<string, number>();
    for (const m of members) counts.set(EVENT_NAMES[m.event] ?? m.event, (counts.get(EVENT_NAMES[m.event] ?? m.event) ?? 0) + 1);
    summary = `【升级通知】合并 ${members.length} 条（${[...counts].map(([name, n]) => `${name} ${n}`).join('、')}）\n${members.map(m => `- ${memberLine(m, needOf)}`).join('\n')}`;
  }
  return `${summary}\n\n结构化负载（JSON）：\n${JSON.stringify(compactPayload(notice))}`;
}

/** 去掉幕僚长自己的事件；全部去掉时返回 null。 */
export function withoutSelf(notice: Notice, selfId: string): Notice | null {
  if (!notice.events?.length) return notice.agentId === selfId ? null : notice;
  const kept = notice.events.filter(member => member.agentId !== selfId);
  if (!kept.length) return null;
  if (kept.length === notice.events.length) return notice;
  return kept.length === 1 ? { ...kept[0]!, id: notice.id } : { ...kept[0]!, id: notice.id, events: kept };
}

/**
 * 发给幕僚长会话。连不上目标主机、列表失败、找不到目标：已知没有发送，抛出可重试的错误。
 * 发送本身报错：结果未知，抛出 unknown 错误，调用方不重发。来源是幕僚长自己：抛出 suppressed，只记录。
 */
export function createAgentChannel(deps: AgentChannelDeps): (notice: Notice) => Promise<AgentDelivery> {
  return async notice => {
    const serverId = deps.target.serverId;
    let host: AgentChannelHost;
    try { host = await deps.open(serverId); }
    catch { throw new AgentChannelError('连不上幕僚长会话所在主机', 'send-failed'); }
    try {
      let chief: TargetAgent | null;
      try { chief = pickTarget(deps.target, await host.workspaces(), await host.agents(deps.target.agentLabels)); }
      catch { throw new AgentChannelError('读取幕僚长会话失败', 'send-failed'); }
      if (!chief) throw new AgentChannelError(`找不到幕僚长会话（工作区标签“${deps.target.workspaceLabel}”）`, 'target-missing');
      // 只有本机的会话编号能和事件来源比较；目标在另一台主机时来源不可能是它。
      const outgoing = withoutSelf(notice, chief.id);
      if (!outgoing) throw Object.assign(Error('事件来自幕僚长会话自己，仅记录'), { suppressed: true });
      try { await host.send(chief.id, agentMessage(outgoing, deps.needOf), notice.id); }
      catch { throw new AgentChannelError('发给幕僚长会话失败，结果未知', 'send-failed', true); }
      return { agentId: chief.id, serverId: serverId ?? null, title: chief.title ?? null };
    } finally {
      await host.close?.().catch(() => {});
    }
  };
}

type Ready = Awaited<ReturnType<SharedDaemon['ready']>>;
type ChannelApi = Ready['paseo'];
const PAGE_LIMIT = 100;

/** 分页读完列表；游标不前进时报错，不按不完整的列表判断。 */
async function readAll<Entry>(fetch: (cursor: string | undefined) => Promise<{ entries: Entry[]; pageInfo: { hasMore?: boolean; nextCursor?: string | null } }>): Promise<Entry[]> {
  const all: Entry[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await fetch(cursor);
    all.push(...page.entries);
    if (!page.pageInfo.hasMore) return all;
    if (!page.pageInfo.nextCursor || page.pageInfo.nextCursor === cursor) throw Error('列表不完整');
    cursor = page.pageInfo.nextCursor;
  }
}

/** 幕僚长会话通道在一台主机上的读写：本机用共享连接，另一台主机经已登记主机通道。 */
export function channelHost(api: ChannelApi, signal: AbortSignal, close?: () => Promise<void>): AgentChannelHost {
  return {
    workspaces: () => readAll(cursor => api.workspaces.list({ includeBackground: true, page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) } }) as never)
      .then(entries => (entries as Array<TargetWorkspace & { labels?: string[] }>).map(w => ({ id: w.id, labels: w.labels ?? [], archivedAt: w.archivedAt ?? null }))),
    agents: labels => readAll(cursor => api.agents.list({ filter: { labels }, includeBackground: true, page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) }, signal }) as never)
      .then(entries => (entries as Array<{ agent: TargetAgent }>).map(({ agent }) => ({ id: agent.id, workspaceId: agent.workspaceId ?? null, labels: agent.labels ?? {}, archivedAt: agent.archivedAt ?? null, updatedAt: agent.updatedAt ?? null, title: agent.title ?? null }))),
    send: (agentId, text, messageId) => api.agents.ref(agentId).send(text, { activeTurnBehavior: 'queue', messageId }),
    ...(close ? { close } : {}),
  };
}

/** 打开目标主机：serverId 不写或等于本机时用共享连接，否则经已登记主机通道连到对方。 */
export function channelOpener(ready: () => Promise<Pick<Ready, 'paseo' | 'client'>>, signal: AbortSignal): (serverId: string | undefined) => Promise<AgentChannelHost> {
  return async serverId => {
    const { paseo, client } = await ready();
    const local = (client as { getLastServerInfoMessage?: () => { serverId?: string } | null }).getLastServerInfoMessage?.()?.serverId ?? null;
    if (!serverId || serverId === local) return channelHost(paseo, signal);
    const peer = await connectRegisteredHost(client, serverId);
    return channelHost(createPaseoApi(peer), signal, () => peer.close());
  };
}
