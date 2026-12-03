import { join } from 'node:path';
import type { DaemonClient } from '@getpaseo/client/internal/daemon-client';
import type { CapacitySession, CapacityStage } from '../../../shared/capacity.ts';
import { parseWorkspaceTitle } from '../../../shared/task-overview-stage.ts';
import { parentLink } from '../../core/session-roles.ts';
import { isChief } from '../task-overview-registry/access.ts';
import { accountMap, providerEnvs } from '../usage-claude-accounts/account-map.ts';
import { digest } from '../usage-claude-accounts/continuity.ts';
import { isLocalUsageInput, type CombinedUsageInput } from '../../../shared/continuity-input.ts';
import { ContinuousUsage } from '../usage-claude-accounts/continuous-usage.ts';

const HEAVY = new Set(['开发中', '验证中', '发布中', '生产部署', '最终验收', '复盘合并中']);
const MEDIUM = new Set(['问题核实', '需求分析', '复盘意见实施', '等 CI', '等待 CI']);
const LIGHT = new Set(['方案待确认', '复盘待审', '空闲巡检', '已完成', '暂停']);

export function sessionStage(role: CapacitySession['role'], status: string, title?: string | null): { stage: CapacityStage; unknown: boolean } {
  if (role === 'main') {
    const value = parseWorkspaceTitle(title)?.rawStage ?? '';
    if (HEAVY.has(value)) return { stage: 'heavy', unknown: false };
    if (LIGHT.has(value)) return { stage: 'light', unknown: false };
    return { stage: 'medium', unknown: !MEDIUM.has(value) };
  }
  if (status === 'running' || status === 'initializing') return { stage: 'heavy', unknown: false };
  if (status === 'idle' || status === 'error' || status === 'waiting') return { stage: 'light', unknown: false };
  return { stage: 'medium', unknown: true };
}

export interface LocalLoad {
  accounts: Array<{ provider: string; key: string; verified: boolean; reportKey?: string; sessions: CapacitySession[]; legacy: CapacitySession[] }>;
  unknownStages: boolean;
}

export async function collectLocalLoad(
  client: DaemonClient, home: string, hostId: string,
  injected?: { mapping: Map<string, string>; providers: string[] },
  legacy = false,
): Promise<LocalLoad> {
  const verified = new Set<string>();
  const envs = injected ? new Map(injected.providers.map(id => [id, {}])) : providerEnvs(home);
  const usage = new ContinuousUsage({ home, directory: join(home, 'github-subscriptions', 'quota'), renewal: false });
  const mappingPromise = injected ? Promise.resolve(injected.mapping) : accountMap(home, async scope => {
    const accounts = await (legacy ? usage.discover(scope) : usage.discoverForCapacity(scope));
    for (const account of accounts) {
      const input = account.input as CombinedUsageInput;
      if (input.route?.store === 'cross-user'
        || (input.route && isLocalUsageInput(input) && usage.history.verifiedIdentity(input)?.key === account.key)) verified.add(account.key);
    }
    return accounts;
  });
  const workspaceMap = new Map<string, { pinned?: boolean; archived: boolean; title?: string | null }>();
  let cursor: string | undefined;
  do {
    const page = await client.fetchWorkspaces({ includeBackground: true, page: { limit: 100, cursor } });
    for (const workspace of page.entries) {
      workspaceMap.set(workspace.id, { pinned: !!workspace.pinnedAt, archived: !!workspace.archivingAt, title: workspace.title ?? workspace.name });
    }
    if (!page.pageInfo.hasMore) break;
    if (!page.pageInfo.nextCursor || cursor === page.pageInfo.nextCursor) throw Error('工作区列表不完整');
    cursor = page.pageInfo.nextCursor;
  } while (true);
  const grouped = new Map<string, { sessions: CapacitySession[]; legacy: CapacitySession[] }>();
  let unknownStages = false;
  cursor = undefined;
  do {
    const page: Awaited<ReturnType<DaemonClient['fetchAgents']>> = await client.fetchAgents({ includeBackground: true, filter: { includeArchived: false }, page: { limit: 100, cursor } });
    for (const { agent } of page.entries) {
      const provider = agent.provider.split('/')[0]!;
      if (!envs.has(provider) || agent.archivedAt || agent.status === 'closed') continue;
      const workspace = agent.workspaceId ? workspaceMap.get(agent.workspaceId) : undefined;
      const labels = agent.labels ?? {};
      const chief = labels.role === 'coordinator' || isChief({ labels, title: agent.title ?? null });
      const role = chief ? 'chief' : parentLink({ labels }) && labels.role !== 'main' ? 'child'
        : labels.role === 'main' || workspace?.pinned ? 'main' : 'other';
      const { stage, unknown } = sessionStage(role, agent.status, workspace?.title);
      const item = { id: agent.id, hostId, provider, status: agent.status, role, stage } satisfies CapacitySession;
      const group = grouped.get(provider) ?? { sessions: [], legacy: [] };
      if (!workspace?.archived) {
        group.sessions.push(item);
        if (workspace?.pinned) group.legacy.push(item);
        unknownStages ||= unknown;
      }
      grouped.set(provider, group);
    }
    if (!page.pageInfo.hasMore) break;
    if (!page.pageInfo.nextCursor || cursor === page.pageInfo.nextCursor) throw Error('会话列表不完整');
    cursor = page.pageInfo.nextCursor;
  } while (true);
  const mapping = await mappingPromise;
  return {
    unknownStages,
    accounts: [...envs.keys()].map(provider => {
      const reportKey = mapping.get(provider);
      const confirmed = !!reportKey && verified.has(reportKey);
      const key = digest(JSON.stringify(confirmed ? ['claude', reportKey] : [hostId, reportKey ?? provider]));
      return { provider, reportKey, key, verified: confirmed, ...(grouped.get(provider) ?? { sessions: [], legacy: [] }) };
    }),
  };
}
