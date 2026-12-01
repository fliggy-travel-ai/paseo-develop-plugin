import {
  SessionFactsOutputSchema,
  taskOverviewSessionFacts,
  type HostState,
  type TaskOverviewNeedFile,
  type TaskOverviewSessionFacts,
} from '../../../shared/task-overview.ts';
import { needKeyOf } from '../../../shared/task-overview-derive.ts';
import { factsOutputFromSnapshots, type SnapshotLike } from './fallback.ts';
import type { TaskOverviewSessionsService } from '../task-overview-sessions/service.ts';
import { summarizeError } from '../../core/modules.ts';
import { isMissingRpcMethodError } from '../../core/rpc-errors.ts';

/**
 * 汇总一个需求的会话事实：本机直接读，另一台主机经主机路由读。
 *
 * 要读的会话：主会话、工单显式关联的会话、交接、验收和兜圈子登记涉及的会话，加上各主机上带本需求 `need`（或 `issue`）标签的会话。
 * - 本机：调 `MainServices.taskOverviewSessions.facts({ agentIds, need })`。模块没运行时从会话快照降级生成，本机标 `partial`。
 * - 另一台主机：调对方的 `task-overview.session-facts`（带 `need`）。超时用上次缓存并标 `partial`；
 *   其他错误时列对方会话快照降级：像“没有这个 RPC”标 `old-plugin`，否则标 `partial`；离线时用缓存并标 `offline`。
 */
export interface HostRef { id: string; name: string; online: boolean }

export interface CollectPort {
  selfHost(): Promise<HostRef>;
  /** 全部主机（含本机）；读不到时抛错，只汇总本机。 */
  hosts(): Promise<HostRef[]>;
  /** 本机模块 `taskOverview.sessions` 的服务（`MainServices.taskOverviewSessions`）；没有运行时为 null。 */
  localService(): TaskOverviewSessionsService | null;
  /** 降级用：本机带 `need`（或 `issue`）标签的会话，加上 `ids` 中能在本机找到的会话。 */
  localAgents(need: string, ids: readonly string[]): Promise<SnapshotLike[]>;
  /** 另一台主机的 `task-overview.session-facts`（带 `need`）。超时由实现控制，超时抛 `DeadlineError`。 */
  remoteFacts(hostId: string, agentIds: readonly string[], need: string): Promise<unknown>;
  /** 降级用：另一台主机带 `need` 标签的会话加上 `ids` 中能找到的会话。 */
  remoteAgents(hostId: string, need: string, ids: readonly string[]): Promise<SnapshotLike[]>;
  /** 错误是否是超时（超时不再尝试降级读取）。 */
  isTimeout(error: unknown): boolean;
  now(): number;
}

export interface CollectedFacts {
  facts: TaskOverviewSessionFacts[];
  hosts: HostState[];
  /** 主机编号 → 子会话卡片的说明。 */
  notes: Map<string, string>;
}

/** 需求文件中显式提到的会话编号。 */
export function referencedAgentIds(file: TaskOverviewNeedFile): string[] {
  const ids = new Set<string>([file.mainAgentId]);
  for (const ticket of Object.values(file.tickets)) {
    ticket.sessions.forEach(id => ids.add(id));
    ticket.handoffs.forEach(record => { ids.add(record.from); ids.add(record.to); });
    ticket.acceptance.forEach(round => { if (round.sessionId) ids.add(round.sessionId); });
  }
  Object.keys(file.loopMarks).forEach(id => ids.add(id));
  return [...ids];
}

const OLD_PLUGIN_NOTE = '这台主机未安装新版插件，只有基础字段，没有待办和最后回复';
const LOCAL_FALLBACK_NOTE = '本机会话事实采集模块未运行，只有基础字段，没有待办和最后回复';

export class FactsCollector {
  private readonly port: CollectPort;
  /**
   * 需求 → 主机编号 → 会话编号 → 上次读到的完整事实。每轮采集后只保留需求文件仍在引用、
   * 或带本需求标签的会话；需求文件删除时整块丢掉（`forget`）。
   */
  private readonly cache = new Map<string, Map<string, Map<string, TaskOverviewSessionFacts>>>();

  constructor(port: CollectPort) {
    this.port = port;
  }

  private hostCache(need: string, hostId: string): Map<string, TaskOverviewSessionFacts> | undefined {
    return this.cache.get(need)?.get(hostId);
  }

  private remember(need: string, hostId: string, facts: readonly TaskOverviewSessionFacts[]) {
    const byHost = this.cache.get(need) ?? new Map<string, Map<string, TaskOverviewSessionFacts>>();
    const map = byHost.get(hostId) ?? new Map<string, TaskOverviewSessionFacts>();
    for (const fact of facts) map.set(fact.agentId, fact);
    byHost.set(hostId, map);
    this.cache.set(need, byHost);
  }

  private cached(hostId: string, need: string, ids: ReadonlySet<string>): TaskOverviewSessionFacts[] {
    return [...(this.hostCache(need, hostId)?.values() ?? [])].filter(fact => ids.has(fact.agentId) || needKeyOf(fact.labels) === need);
  }

  /** 丢掉一个需求的缓存（需求文件已删除）。 */
  forget(need: string): void {
    this.cache.delete(need);
  }

  /** 缓存中的会话数，测试用。 */
  cacheSize(need?: string): number {
    const needs = need ? [this.cache.get(need)] : [...this.cache.values()];
    return needs.reduce((sum, byHost) => sum + [...(byHost?.values() ?? [])].reduce((inner, map) => inner + map.size, 0), 0);
  }

  /** 每轮采集后修剪：只留需求文件仍在引用、或带本需求标签的会话。 */
  private prune(need: string, ids: ReadonlySet<string>) {
    const byHost = this.cache.get(need);
    if (!byHost) return;
    for (const [hostId, map] of byHost) {
      for (const [agentId, fact] of map) if (!ids.has(agentId) && needKeyOf(fact.labels) !== need) map.delete(agentId);
      if (!map.size) byHost.delete(hostId);
    }
    if (!byHost.size) this.cache.delete(need);
  }

  /** 快照里的状态是新的；缓存里的待办、最后回复等在完整读取暂时失败时沿用。 */
  private withCache(need: string, hostId: string, base: readonly TaskOverviewSessionFacts[], useCache: boolean): TaskOverviewSessionFacts[] {
    const cache = useCache ? this.hostCache(need, hostId) : undefined;
    return base.map(fact => {
      const previous = cache?.get(fact.agentId);
      return previous
        ? { ...previous, status: fact.status, working: fact.working, archivedAt: fact.archivedAt, labels: fact.labels, title: fact.title,
          pendingPermissions: fact.pendingPermissions, pendingQuestions: fact.pendingQuestions, context: fact.context, collectedAt: fact.collectedAt }
        : fact;
    });
  }

  async collect(file: TaskOverviewNeedFile): Promise<CollectedFacts> {
    const at = new Date(this.port.now()).toISOString();
    const wanted = referencedAgentIds(file);
    const wantedSet = new Set(wanted);
    const self = await this.port.selfHost();
    const hostStates: HostState[] = [];
    const notes = new Map<string, string>();
    const facts: TaskOverviewSessionFacts[] = [];

    // 本机
    const service = this.port.localService();
    let localFound: string[] = [];
    if (service) {
      try {
        const local = await service.facts({ agentIds: wanted, need: file.need });
        this.remember(file.need, self.id, local.sessions);
        facts.push(...local.sessions);
        localFound = local.sessions.map(fact => fact.agentId);
        hostStates.push({ hostId: self.id, name: self.name, state: 'ok', error: null, collectedAt: local.collectedAt });
      } catch (error) {
        localFound = await this.localFallback(file, wanted, self, at, facts, hostStates, notes, summarizeError(error));
      }
    } else {
      localFound = await this.localFallback(file, wanted, self, at, facts, hostStates, notes, '本机会话事实采集模块未运行');
    }
    const found = new Set(localFound);

    // 另一台主机
    let others: HostRef[] = [];
    try { others = (await this.port.hosts()).filter(host => host.id !== self.id); }
    catch { others = []; }
    const remaining = wanted.filter(id => !found.has(id));
    for (const host of others) {
      if (!host.online) {
        facts.push(...this.cached(host.id, file.need, wantedSet));
        hostStates.push({ hostId: host.id, name: host.name, state: 'offline', error: '主机离线', collectedAt: null });
        notes.set(host.id, '主机离线，显示上次采集的数据');
        continue;
      }
      try {
        const output = SessionFactsOutputSchema.parse(await this.port.remoteFacts(host.id, remaining, file.need));
        this.remember(file.need, host.id, output.sessions);
        facts.push(...output.sessions);
        hostStates.push({ hostId: host.id, name: host.name, state: 'ok', error: null, collectedAt: output.collectedAt });
        continue;
      } catch (error) {
        const reason = summarizeError(error);
        if (this.port.isTimeout(error)) {
          facts.push(...this.cached(host.id, file.need, wantedSet));
          hostStates.push({ hostId: host.id, name: host.name, state: 'partial', error: reason, collectedAt: null });
          notes.set(host.id, '这台主机响应超时，显示上次采集的数据');
          continue;
        }
        const old = isMissingRpcMethodError(error);
        try {
          const snapshots = await this.port.remoteAgents(host.id, file.need, remaining);
          const base = factsOutputFromSnapshots(snapshots.map(agent => agent.id), snapshots, host.id, at).sessions;
          facts.push(...this.withCache(file.need, host.id, base, !old));
          hostStates.push({ hostId: host.id, name: host.name, state: old ? 'old-plugin' : 'partial', error: reason, collectedAt: at });
          notes.set(host.id, old ? OLD_PLUGIN_NOTE : '这台主机的会话事实读取失败，待办和最后回复显示上次采集的数据');
        } catch (listError) {
          facts.push(...this.cached(host.id, file.need, wantedSet));
          hostStates.push({ hostId: host.id, name: host.name, state: 'partial', error: summarizeError(listError), collectedAt: null });
          notes.set(host.id, '读不到这台主机，显示上次采集的数据');
        }
      }
    }
    const unique = new Map<string, TaskOverviewSessionFacts>();
    for (const fact of facts) if (!unique.has(fact.agentId)) unique.set(fact.agentId, fact);
    this.prune(file.need, wantedSet);
    return { facts: [...unique.values()], hosts: hostStates, notes };
  }

  /** 本机降级：从会话快照生成基础事实，本机标“部分数据”。返回本机找到的会话编号。 */
  private async localFallback(file: TaskOverviewNeedFile, wanted: readonly string[], self: HostRef, at: string,
    facts: TaskOverviewSessionFacts[], hostStates: HostState[], notes: Map<string, string>, reason: string): Promise<string[]> {
    try {
      const snapshots = await this.port.localAgents(file.need, wanted);
      const base = factsOutputFromSnapshots(snapshots.map(agent => agent.id), snapshots, self.id, at).sessions;
      facts.push(...this.withCache(file.need, self.id, base, true));
      hostStates.push({ hostId: self.id, name: self.name, state: 'partial', error: reason, collectedAt: at });
      notes.set(self.id, LOCAL_FALLBACK_NOTE);
      return base.map(fact => fact.agentId);
    } catch (error) {
      facts.push(...this.cached(self.id, file.need, new Set(wanted)));
      hostStates.push({ hostId: self.id, name: self.name, state: 'partial', error: summarizeError(error), collectedAt: null });
      notes.set(self.id, '读不到本机会话，显示上次采集的数据');
      return [];
    }
  }
}

export const SESSION_FACTS_RPC = taskOverviewSessionFacts.name;
