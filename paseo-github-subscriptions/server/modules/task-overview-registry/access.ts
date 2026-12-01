import { needKeyOf } from '../../../shared/task-overview-derive.ts';
import { isChildSession, isMainSession, parentLink, type AgentLookup, type RoleAgent, type WorkspaceRoles } from '../../core/session-roles.ts';
import { CHIEF_ROLE } from '../ops-host-disk/runtime.ts';
import { HOST_DISK_FALLBACK } from '../ops-host-disk/config.ts';

/**
 * 谁能拿到、谁能用任务概览工具（定稿决定“按事实直接定下的问题”第 1 条）。
 * - 注入：会话打开时有 `role=main`，或是置顶工作区里的主会话且不是子会话。总协调会话不注入。
 * - 执行：每次用 `context.paseo` 重读调用方标签；写工具要求 `role=main`，三个工具都要求能取到需求键（`need`，没有时 `issue`）。
 */
export interface SessionRef {
  agentId: string;
  workspaceId: string | null;
  title: string | null;
  labels: Readonly<Record<string, string>>;
}

/** 总协调会话：`role=chief-of-staff`，或标题以总协调前缀开头（同主机资源告警模块）。 */
export function isChief(session: Pick<SessionRef, 'labels' | 'title'>): boolean {
  return session.labels.role === CHIEF_ROLE || (session.title ?? '').startsWith(HOST_DISK_FALLBACK.chiefTitlePrefix);
}

/**
 * 是否注入三个工具。`roles` 为 null（置顶状态读不到）时只看 `role=main`。
 * `lookup` 用来判断父会话是否在同一工作区，没有时按工作区判定。
 */
export function shouldInject(session: SessionRef, roles: WorkspaceRoles | null, lookup?: AgentLookup): boolean {
  if (isChief(session)) return false;
  if (session.labels.role === 'main') return true;
  if (!roles) return false;
  const ref = { id: session.agentId, workspaceId: session.workspaceId, labels: { ...session.labels } };
  return isMainSession(ref, roles, lookup) && !isChildSession(ref, roles, lookup);
}

/**
 * 会话打开时决定是否注入。`role=main` 直接注入；否则读置顶状态，会话在置顶工作区且有父会话标签时读父会话，
 * 判断它是不是与父会话同在一个工作区的子会话。置顶状态读不到时不注入（写工具执行时还会再检查 role=main）。
 */
export async function decideInjection(session: SessionRef, deps: {
  readRoles(): Promise<WorkspaceRoles>;
  fetchAgent(agentId: string): Promise<Pick<RoleAgent, 'workspaceId' | 'archivedAt'> | null>;
}): Promise<boolean> {
  if (session.labels.role === 'main' || isChief(session)) return shouldInject(session, null);
  const roles = await deps.readRoles().catch(() => null);
  if (!roles || !session.workspaceId || !roles.pinned.has(session.workspaceId)) return false;
  const link = parentLink({ labels: { ...session.labels } });
  let lookup: AgentLookup | undefined;
  if (link) {
    const parent = await deps.fetchAgent(link.agentId).catch(() => null);
    lookup = id => (id === link.agentId && parent ? parent : undefined);
  }
  return shouldInject(session, roles, lookup);
}

export type CallerCheck = { ok: true; need: string } | { ok: false; reason: string };

/** 执行时检查调用方。`write` 为 true 时要求 `role=main`。 */
export function checkCaller(session: Pick<SessionRef, 'labels' | 'title'> | null, write: boolean): CallerCheck {
  if (!session) return { ok: false, reason: '读不到调用方会话，不能使用任务概览工具' };
  if (isChief(session)) return { ok: false, reason: '总协调会话只读任务概览，不能登记' };
  if (write && session.labels.role !== 'main') {
    return { ok: false, reason: '只有带 role=main 标签的主会话可以登记任务概览。请先给本会话补 role=main 和 need=<需求单号> 标签' };
  }
  const need = needKeyOf(session.labels);
  if (!need) return { ok: false, reason: '本会话没有 need 或 issue 标签（纯数字需求单号），取不到需求键。请先补 need=<需求单号> 标签' };
  return { ok: true, need };
}
