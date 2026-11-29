import type { HostDiskSection } from './config.ts';

export const CHIEF_ROLE = 'chief-of-staff';
export const CLEANUP_ROLE = 'disk-cleanup';
const GIB = 1024 ** 3;

export interface HostReading {
  readonly disks: ReadonlyArray<{ readonly path: string; readonly freeBytes: number }>;
  readonly freeMemoryBytes: number;
}

export interface AgentSummary {
  readonly id: string;
  readonly title?: string | null;
  readonly status?: string;
  readonly archivedAt?: string | null;
  readonly labels?: Record<string, string>;
}

export interface HostDiskDeps {
  read(): Promise<HostReading>;
  agents(): Promise<AgentSummary[]>;
  send(agentId: string, text: string): Promise<void>;
  create(options: { title: string; initialPrompt: string; labels: Record<string, string> }): Promise<string>;
  log(line: string): void;
  now?(): number;
}

export type CheckOutcome =
  | { readonly state: 'ok' }
  | { readonly state: 'repeat-wait'; readonly problems: string[] }
  | { readonly state: 'sent-chief'; readonly agentId: string; readonly problems: string[] }
  | { readonly state: 'cleanup-running'; readonly agentId: string; readonly problems: string[] }
  | { readonly state: 'created-cleanup'; readonly agentId: string; readonly problems: string[] }
  | { readonly state: 'no-handler'; readonly problems: string[] };

const gib = (bytes: number) => (bytes / GIB).toFixed(1);

/** 列出低于设定值的项目；全部正常时返回空数组。 */
export function lowResources(reading: HostReading, config: HostDiskSection): string[] {
  const problems = reading.disks.filter(disk => disk.freeBytes < config.minFreeDiskGiB * GIB)
    .map(disk => `${disk.path} 剩余 ${gib(disk.freeBytes)} GiB（低于 ${config.minFreeDiskGiB} GiB）`);
  if (config.minFreeMemoryGiB !== undefined && reading.freeMemoryBytes < config.minFreeMemoryGiB * GIB) {
    problems.push(`内存剩余 ${gib(reading.freeMemoryBytes)} GiB（低于 ${config.minFreeMemoryGiB} GiB）`);
  }
  return problems;
}

const live = (agent: AgentSummary) => !agent.archivedAt && agent.status !== 'closed' && agent.status !== 'error';

/** 正在运行的总协调会话：带 `role=chief-of-staff` 标签，或标题以配置的前缀开头。 */
export function chiefOf(agents: readonly AgentSummary[], prefix: string): AgentSummary | undefined {
  return agents.find(agent => live(agent) && (agent.labels?.role === CHIEF_ROLE || (agent.title ?? '').startsWith(prefix)));
}

/** 一台主机的资源检查与提醒路由；同一主机持续不足时按 `repeatMinutes` 重复提醒。 */
export class HostDiskMonitor {
  private lastAlertAt: number | undefined;
  private readonly config: HostDiskSection;
  private readonly machine: string;
  private readonly deps: HostDiskDeps;
  constructor(config: HostDiskSection, machine: string, deps: HostDiskDeps) {
    this.config = config;
    this.machine = machine;
    this.deps = deps;
  }

  async check(): Promise<CheckOutcome> {
    const now = this.deps.now?.() ?? Date.now();
    const problems = lowResources(await this.deps.read(), this.config);
    if (problems.length === 0) { this.lastAlertAt = undefined; return { state: 'ok' }; }
    if (this.lastAlertAt !== undefined && now - this.lastAlertAt < this.config.repeatMinutes * 60_000) return { state: 'repeat-wait', problems };
    const agents = await this.deps.agents();
    const text = `【主机资源告警】${this.machine}：${problems.join('；')}。请安排清理：先清运行副本、构建缓存和临时目录，不删除用户数据和他人在用的工作树；处理后回读剩余空间。`;
    const chief = chiefOf(agents, this.config.chiefTitlePrefix);
    if (chief) {
      await this.deps.send(chief.id, text);
      this.lastAlertAt = now;
      this.deps.log(`主机资源告警已交总协调会话 ${chief.id}`);
      return { state: 'sent-chief', agentId: chief.id, problems };
    }
    const running = agents.find(agent => live(agent) && agent.labels?.role === CLEANUP_ROLE);
    if (running) { this.lastAlertAt = now; return { state: 'cleanup-running', agentId: running.id, problems }; }
    if (!this.config.cleanup) {
      this.lastAlertAt = now;
      this.deps.log(`主机资源告警：${problems.join('；')}；没有总协调会话，也没有配置 hostDisk.cleanup`);
      return { state: 'no-handler', problems };
    }
    const agentId = await this.deps.create({ title: `【主机磁盘清理】${this.machine}`, initialPrompt: text, labels: { role: CLEANUP_ROLE } });
    this.lastAlertAt = now;
    this.deps.log(`主机资源告警：没有总协调会话，已建清理会话 ${agentId}`);
    return { state: 'created-cleanup', agentId, problems };
  }
}
