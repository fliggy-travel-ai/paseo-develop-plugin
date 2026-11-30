import { defineRpc } from '@getpaseo/plugin';
import { z } from 'zod';

/** 侧栏工作区状态徽标（模块 workspace.status）：展示心跳数、后台任务数与跨主机运行中子会话数。 */
export const WorkspaceRowStatusSchema = z.object({
  workspaceId: z.string(),
  heartbeats: z.number().int().nonnegative(),
  backgroundRunning: z.number().int().nonnegative(),
  backgroundTotal: z.number().int().nonnegative(),
  runningChildren: z.number().int().nonnegative(),
  totalChildren: z.number().int().nonnegative(),
  selfRunning: z.boolean(),
});
export type WorkspaceRowStatus = z.infer<typeof WorkspaceRowStatusSchema>;

export const WorkspaceStatusSnapshotSchema = z.object({
  workspaces: z.record(z.string(), WorkspaceRowStatusSchema),
  updatedAt: z.string(),
  partialHosts: z.array(z.string()),
});
export type WorkspaceStatusSnapshot = z.infer<typeof WorkspaceStatusSnapshotSchema>;

export const workspaceStatusSnapshot = defineRpc({
  name: 'workspace-status.snapshot',
  input: z.object({}),
  output: WorkspaceStatusSnapshotSchema,
});

export interface WorkspaceStatusAgent {
  id: string;
  hostId: string;
  workspaceId?: string | null;
  status: string;
  activeTurn?: unknown;
  archivedAt?: string | null;
  internal?: boolean;
  backgroundWork?: { count?: number | null; runningCount?: number | null } | null;
  labels?: Record<string, string>;
}

export interface WorkspaceStatusSchedule {
  hostId?: string;
  status: string;
  expiresAt?: string | null;
  target: { type: string; agentId?: string };
}

function agentKey(hostId: string, agentId: string): string {
  return `${hostId}:${agentId}`;
}

export function isAgentActiveWorking(agent: Pick<WorkspaceStatusAgent, 'status' | 'activeTurn'>): boolean {
  return agent.status === 'running' || agent.status === 'initializing' || Boolean(agent.activeTurn);
}

/**
 * 汇总各主机工作区的运行中子会话数（含跨主机子孙会话）、活跃心跳数与后台任务数。
 */
export function summarizeWorkspaceStatuses(input: {
  selfHostId: string;
  agents: readonly WorkspaceStatusAgent[];
  schedules: readonly WorkspaceStatusSchedule[];
  nowMs?: number;
  includeAllHosts?: boolean;
}): Record<string, WorkspaceRowStatus> {
  const nowMs = input.nowMs ?? Date.now();
  const activeAgents = input.agents.filter(agent => !agent.archivedAt && !agent.internal);

  // 按父会话键（parentHostId:parentAgentId）建立子节点索引，避免重复全表扫描。
  const childrenByParent = new Map<string, WorkspaceStatusAgent[]>();
  for (const agent of activeAgents) {
    const parentId = agent.labels?.['paseo.parent-agent-id'];
    if (!parentId) continue;
    const parentHostId = agent.labels?.['paseo.parent-server-id'] || agent.hostId;
    const parentKey = agentKey(parentHostId, parentId);
    const list = childrenByParent.get(parentKey);
    if (list) list.push(agent);
    else childrenByParent.set(parentKey, [agent]);
  }

  // 统计每个会话（hostId:agentId）的活跃心跳数。
  const heartbeatsByAgent = new Map<string, number>();
  for (const schedule of input.schedules) {
    if (schedule.status !== 'active' || schedule.target.type !== 'agent' || !schedule.target.agentId) continue;
    if (schedule.expiresAt && Date.parse(schedule.expiresAt) <= nowMs) continue;
    const key = agentKey(schedule.hostId ?? input.selfHostId, schedule.target.agentId);
    heartbeatsByAgent.set(key, (heartbeatsByAgent.get(key) ?? 0) + 1);
  }

  // 按工作区分组（includeAllHosts 为 true 时包含远端在线主机工作区）。
  const byWorkspace = new Map<string, WorkspaceStatusAgent[]>();
  for (const agent of activeAgents) {
    if (!agent.workspaceId) continue;
    if (!input.includeAllHosts && agent.hostId !== input.selfHostId) continue;
    const list = byWorkspace.get(agent.workspaceId);
    if (list) list.push(agent);
    else byWorkspace.set(agent.workspaceId, [agent]);
  }

  const workspaces: Record<string, WorkspaceRowStatus> = {};
  for (const [workspaceId, wsAgents] of byWorkspace) {
    let heartbeats = 0;
    let backgroundRunning = 0;
    let backgroundTotal = 0;
    let selfRunning = false;

    for (const agent of wsAgents) {
      heartbeats += heartbeatsByAgent.get(agentKey(agent.hostId, agent.id)) ?? 0;
      backgroundTotal += Math.max(0, Math.floor(agent.backgroundWork?.count ?? 0));
      backgroundRunning += Math.max(0, Math.floor(agent.backgroundWork?.runningCount ?? 0));
      if (isAgentActiveWorking(agent)) selfRunning = true;
    }

    // 遍历工作区内会话的全部子孙会话（含同工作区、跨工作区与跨主机子会话），严格排除没有父边指向的根节点自身。
    const rootKeys = new Set(wsAgents.map(agent => agentKey(agent.hostId, agent.id)));
    const descendants = new Map<string, WorkspaceStatusAgent>();
    const queue: WorkspaceStatusAgent[] = [...wsAgents];
    const visited = new Set<string>(rootKeys);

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
      if (isAgentActiveWorking(child)) runningChildren += 1;
    }

    workspaces[workspaceId] = {
      workspaceId,
      heartbeats,
      backgroundRunning,
      backgroundTotal,
      runningChildren,
      totalChildren: descendants.size,
      selfRunning,
    };
  }

  return workspaces;
}
