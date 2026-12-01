import type { SessionFactsOutput, TaskOverviewSessionFacts } from '../../../shared/task-overview.ts';
import { buildSessionFacts } from '../task-overview-sessions/collector.ts';
import { toTrackedAgent } from '../task-overview-sessions/index.ts';

/**
 * 会话事实的降级实现：本机模块 `taskOverview.sessions` 没有运行，或另一台主机没有新版插件时，
 * 只用会话快照的基础字段（状态、标签、待处理请求、上下文）。没有待办、最后回复、失败计数和压缩记录。
 */
export type SnapshotLike = Parameters<typeof toTrackedAgent>[0];

export function factsFromSnapshot(agent: SnapshotLike, hostId: string, collectedAt: string): TaskOverviewSessionFacts {
  return buildSessionFacts(toTrackedAgent(agent), undefined, { hostId, nowIso: collectedAt, tracked: false });
}

/** 输入会话编号和快照，输出与 `task-overview.session-facts` 相同的结构。 */
export function factsOutputFromSnapshots(agentIds: readonly string[], snapshots: readonly SnapshotLike[], hostId: string, collectedAt: string): SessionFactsOutput {
  const byId = new Map(snapshots.map(agent => [agent.id, agent]));
  const sessions: TaskOverviewSessionFacts[] = [];
  const missing: string[] = [];
  for (const id of [...new Set(agentIds)]) {
    const agent = byId.get(id);
    if (agent) sessions.push(factsFromSnapshot(agent, hostId, collectedAt));
    else missing.push(id);
  }
  return { hostId, collectedAt, sessions, missing };
}
