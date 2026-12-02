import type { Notice } from '../../notify/engine.ts';
import type { EscalationTarget } from './config.ts';
import { webhookPayload } from './webhook.ts';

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

export interface AgentDelivery { agentId: string; serverId: string | null }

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

const EVENT_NAMES: Record<string, string> = { asked: '提问', error: '错误', new_project: '新项目', new_workspace: '新工作区', test: '测试' };
const clip = (text: string, max = 120) => { const flat = text.replace(/\s+/g, ' ').trim(); return flat.length > max ? `${flat.slice(0, max)}…` : flat; };

function memberLine(notice: Notice, needOf?: (agentId: string) => string | null): string {
  const parts = [EVENT_NAMES[notice.event] ?? notice.event, `来源：${notice.title || '未命名会话'}`];
  const need = notice.agentId ? needOf?.(notice.agentId) : null;
  if (need) parts.push(`需求 #${need}`);
  if (notice.machine) parts.push(`主机 ${notice.machine}`);
  const text = notice.questionSummary?.text;
  if (text) parts.push(clip(text));
  return parts.join(' · ');
}

/** 第一行中文摘要，之后是与 webhook 相同的结构化负载。 */
export function agentMessage(notice: Notice, needOf?: (agentId: string) => string | null): string {
  const members = notice.events?.length ? notice.events : [notice];
  let summary: string;
  if (members.length === 1) summary = `【升级通知】${memberLine(members[0]!, needOf)}`;
  else {
    const counts = new Map<string, number>();
    for (const m of members) counts.set(EVENT_NAMES[m.event] ?? m.event, (counts.get(EVENT_NAMES[m.event] ?? m.event) ?? 0) + 1);
    summary = `【升级通知】合并 ${members.length} 条（${[...counts].map(([name, n]) => `${name} ${n}`).join('、')}）\n${members.map(m => `- ${memberLine(m, needOf)}`).join('\n')}`;
  }
  return `${summary}\n\n结构化负载（JSON）：\n${JSON.stringify(webhookPayload(notice))}`;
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
      return { agentId: chief.id, serverId: serverId ?? null };
    } finally {
      await host.close?.().catch(() => {});
    }
  };
}
