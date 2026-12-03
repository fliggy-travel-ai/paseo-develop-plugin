import { createPaseoApi } from '@getpaseo/client';
import type { SharedDaemon } from '../../core/daemon.ts';
import type { Notice } from '../../notify/engine.ts';
import { connectRegisteredHost } from '../../notify/peer.ts';
import type { EscalationTarget } from './config.ts';
import type { EscalationTargetAlerts } from './target-alerts.ts';
import { sessionMessage } from '../../notify/session-message.ts';

/**
 * 升级通知的“幕僚长会话”通道：在目标主机上找带工作区标签的工作区中、会话标签全部匹配的未归档会话，
 * 多个取创建时间最新的，用 Paseo 排队发送（不打断正在进行的一轮）。每次投递时现查，接班换会话后自动跟上。
 */
export interface TargetWorkspace { id: string; labels?: readonly string[] | null; archivedAt?: string | null; archivingAt?: string | null }
export interface TargetAgent { id: string; workspaceId?: string | null; labels?: Record<string, string> | null; archivedAt?: string | null; createdAt?: string | null; title?: string | null }

/** 目标主机上的读写接口。本机用共享连接，另一台主机经已登记主机通道。 */
export interface AgentChannelHost {
  workspaces(): Promise<TargetWorkspace[]>;
  /** 按会话标签过滤的未归档会话。 */
  agents(labels: Record<string, string>): Promise<TargetAgent[]>;
  readAgent(agentId: string): Promise<TargetAgent | null>;
  send(agentId: string, text: string, messageId: string): Promise<void>;
  signal?: AbortSignal;
  close?(): Promise<void>;
}

export interface AgentChannelDeps {
  target: EscalationTarget;
  targetAlerts?: EscalationTargetAlerts;
  /** 打开目标主机；serverId 不写表示本机。连不上时抛错。 */
  open(serverId: string | undefined): Promise<AgentChannelHost>;
  /** 来源会话的需求号（会话标签 need 或 issue）。 */
  needOf?(agentId: string): string | null;
  sourceServerId?: string | null;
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

function createdAt(agent: TargetAgent): number {
  const time = Date.parse(agent.createdAt ?? '');
  return Number.isFinite(time) ? time : -Infinity;
}

/** 全部会话通道共用。列表只决定排序，发送前重读候选以排除期间发生的归档或角色变更。 */
export async function resolveTarget(host: AgentChannelHost, target: EscalationTarget, alerts?: EscalationTargetAlerts): Promise<TargetAgent | null> {
  const workspaces = await host.workspaces();
  const labeled = new Set(workspaces.filter(w => !w.archivedAt && !w.archivingAt &&
    w.labels?.includes(target.workspaceLabel)).map(w => w.id));
  const labels = Object.entries(target.agentLabels);
  const eligible = (agent: TargetAgent) => !agent.archivedAt && !!agent.workspaceId && labeled.has(agent.workspaceId) &&
    labels.every(([key, value]) => agent.labels?.[key] === value);
  const candidates = (await host.agents(target.agentLabels)).filter(eligible);
  candidates.sort((left, right) => createdAt(right) - createdAt(left) || left.id.localeCompare(right.id));
  for (const [index, candidate] of candidates.entries()) {
    if (host.signal?.aborted) throw Error('幕僚长通道已停止');
    const current = await host.readAgent(candidate.id);
    if (host.signal?.aborted) throw Error('幕僚长通道已停止');
    if (!current || !eligible(current)) continue;
    alerts?.observe(candidates.slice(index).map(agent => agent.id));
    return current;
  }
  if (host.signal?.aborted) throw Error('幕僚长通道已停止');
  alerts?.observe([]);
  return null;
}

export function agentMessage(notice: Notice, needOf?: (id: string) => string | null, sourceServerId?: string | null): string {
  return sessionMessage(notice, { heading: '升级通知', needOf, sourceServerId });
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
      try { chief = await resolveTarget(host, deps.target, deps.targetAlerts); }
      catch { throw new AgentChannelError('读取幕僚长会话失败', 'send-failed'); }
      if (!chief) throw new AgentChannelError(`找不到幕僚长会话（工作区标签“${deps.target.workspaceLabel}”）`, 'target-missing');
      // 只有本机的会话编号能和事件来源比较；目标在另一台主机时来源不可能是它。
      const outgoing = withoutSelf(notice, chief.id);
      if (!outgoing) throw Object.assign(Error('事件来自幕僚长会话自己，仅记录'), { suppressed: true });
      try { await host.send(chief.id, agentMessage(outgoing, deps.needOf, deps.sourceServerId), notice.id); }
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
    signal,
    workspaces: () => readAll(cursor => api.workspaces.list({ includeBackground: true, page: { limit: PAGE_LIMIT, cursor } })),
    agents: labels => readAll(cursor => api.agents.list({ filter: { labels, includeArchived: false }, includeBackground: true, page: { limit: PAGE_LIMIT, cursor }, signal }))
      .then(entries => entries.map(({ agent }) => agent)),
    readAgent: async id => (await api.agents.ref(id).refresh())?.agent ?? null,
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
