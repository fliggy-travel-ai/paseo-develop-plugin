/**
 * 置顶工作区排序规则（纯函数，服务端与客户端共用）：
 * 1. 幕僚长（带 `幕僚长` 标签、标题为 `幕僚长` 或会话带 `role=chief-of-staff`）永远排第一；
 * 2. 周期性任务（`【每日】` / `【每周】` / `【每月】` 或带 `paseo.schedule-id`）；
 * 3. 其他主会话：按 DSH 官方需求阶段倒序排列，越接近完结排在越上面，暂停排最后。
 */
export const DSH_STAGES_NEAR_DONE = [
  '已完成',
  '复盘合并中',
  '复盘意见实施',
  '复盘待审',
  '最终验收',
  '生产部署',
  '验证中',
  '开发中',
  '方案待确认',
  '问题核实',
] as const;

export const PAUSED_STAGE = '暂停';

const STAGE_RANK = new Map<string, number>([
  ...DSH_STAGES_NEAR_DONE.map((stage, index) => [stage, index] as const),
  [PAUSED_STAGE, DSH_STAGES_NEAR_DONE.length + 1],
]);

export interface OrderedWorkspaceInput {
  id: string;
  hostId: string;
  title: string;
  pinnedAt: string | null;
  labels: readonly string[];
  hasScheduleAgent?: boolean;
  hasChiefAgent?: boolean;
}

export interface PinnedWorkspaceClassification {
  /** 0 = 幕僚长, 1 = 周期性任务, 2 = 其他主会话 */
  group: 0 | 1 | 2;
  subRank: number;
  stage: string | null;
}

/** 从工作区标题的 `【...】` 中提取已知 DSH 阶段名称。 */
export function extractWorkspaceStage(title: string): string | null {
  const matches = title.matchAll(/【([^【】]+)】/g);
  for (const match of matches) {
    const token = match[1]?.trim();
    if (token && STAGE_RANK.has(token)) return token;
  }
  return null;
}

export function classifyPinnedWorkspace(workspace: OrderedWorkspaceInput): PinnedWorkspaceClassification {
  const title = workspace.title.trim();
  const isChief =
    workspace.labels.includes('幕僚长') ||
    Boolean(workspace.hasChiefAgent) ||
    title === '幕僚长';
  if (isChief) {
    return { group: 0, subRank: 0, stage: null };
  }

  if (title.startsWith('【每日】')) return { group: 1, subRank: 0, stage: null };
  if (title.startsWith('【每周】')) return { group: 1, subRank: 1, stage: null };
  if (title.startsWith('【每月】')) return { group: 1, subRank: 2, stage: null };
  if (workspace.hasScheduleAgent) return { group: 1, subRank: 3, stage: null };

  const stage = extractWorkspaceStage(title);
  const subRank = stage !== null ? STAGE_RANK.get(stage)! : DSH_STAGES_NEAR_DONE.length;
  return { group: 2, subRank, stage };
}

export function sortPinnedWorkspaces<T extends OrderedWorkspaceInput>(workspaces: readonly T[]): T[] {
  return [...workspaces].sort((left, right) => {
    const a = classifyPinnedWorkspace(left);
    const b = classifyPinnedWorkspace(right);
    if (a.group !== b.group) return a.group - b.group;
    if (a.subRank !== b.subRank) return a.subRank - b.subRank;
    const pinOrder = (right.pinnedAt ?? '').localeCompare(left.pinnedAt ?? '');
    if (pinOrder !== 0) return pinOrder;
    return left.title.localeCompare(right.title, 'zh-CN');
  });
}

export interface LiveAgentLike {
  id: string;
  hostId: string;
  workspaceId: string;
  status: string;
  backgroundWork?: { count?: number | null } | null;
  parentAgent?: { hostId: string; id: string } | null;
  parentAgentId?: string | null;
  labels?: Readonly<Record<string, string>>;
}

export interface LiveWorkspaceMetrics {
  selfRunning: boolean;
  runningChildren: number;
  backgroundCount: number;
  hasScheduleAgent: boolean;
  hasChiefAgent: boolean;
}

/**
 * 从客户端多主机实时代理列表中，按 `hostId:workspaceId` 汇总各工作区的运行状态、跨主机运行中子会话数与后台任务数。
 */
export function computeLiveWorkspaceMetrics(agents: readonly LiveAgentLike[]): Map<string, LiveWorkspaceMetrics> {
  const agentKey = (hostId: string, id: string) => `${hostId}:${id}`;
  const isRunning = (status: string) => status === 'running' || status === 'initializing';

  const childrenByParent = new Map<string, LiveAgentLike[]>();
  const byWorkspace = new Map<string, LiveAgentLike[]>();

  for (const agent of agents) {
    if (agent.workspaceId) {
      const wsKey = `${agent.hostId}:${agent.workspaceId}`;
      const list = byWorkspace.get(wsKey);
      if (list) list.push(agent);
      else byWorkspace.set(wsKey, [agent]);
    }
    const parentId = agent.parentAgent?.id ?? agent.labels?.['paseo.parent-agent-id'] ?? agent.parentAgentId ?? null;
    if (!parentId) continue;
    const parentHostId = agent.parentAgent?.hostId ?? agent.labels?.['paseo.parent-server-id'] ?? agent.hostId;
    const pKey = agentKey(parentHostId, parentId);
    const list = childrenByParent.get(pKey);
    if (list) list.push(agent);
    else childrenByParent.set(pKey, [agent]);
  }

  const metrics = new Map<string, LiveWorkspaceMetrics>();
  for (const [wsKey, wsAgents] of byWorkspace) {
    let selfRunning = false;
    let backgroundCount = 0;
    let hasScheduleAgent = false;
    let hasChiefAgent = false;

    for (const agent of wsAgents) {
      if (isRunning(agent.status)) selfRunning = true;
      backgroundCount += Math.max(0, Math.floor(agent.backgroundWork?.count ?? 0));
      if (agent.labels?.['paseo.schedule-id']) hasScheduleAgent = true;
      if (agent.labels?.role === 'chief-of-staff') hasChiefAgent = true;
    }

    const visited = new Set(wsAgents.map(agent => agentKey(agent.hostId, agent.id)));
    const queue = [...wsAgents];
    const descendants = new Map<string, LiveAgentLike>();
    for (let index = 0; index < queue.length; index += 1) {
      const current = queue[index]!;
      const directChildren = childrenByParent.get(agentKey(current.hostId, current.id)) ?? [];
      for (const child of directChildren) {
        const key = agentKey(child.hostId, child.id);
        descendants.set(key, child);
        if (!visited.has(key)) {
          visited.add(key);
          queue.push(child);
        }
      }
    }

    let runningChildren = 0;
    for (const child of descendants.values()) {
      if (isRunning(child.status)) runningChildren += 1;
    }

    metrics.set(wsKey, {
      selfRunning,
      runningChildren,
      backgroundCount,
      hasScheduleAgent,
      hasChiefAgent,
    });
  }

  return metrics;
}
