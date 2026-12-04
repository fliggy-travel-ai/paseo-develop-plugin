import { createHash } from 'node:crypto';
import {
  TASK_OVERVIEW_LIMITS,
  type FailureStreak,
  type SessionContext,
  type SessionFactsOutput,
  type SessionTodo,
  type TaskOverviewSessionFacts,
} from '../../../shared/task-overview.ts';

/**
 * 任务概览的会话事实采集（模块 taskOverview.sessions）。
 *
 * 做法（细化文档第 1 节第 8 条）：
 * - 用会话列表订阅找被跟踪的会话：本机、未归档、未关闭、不是内部会话、Provider 可用，并满足任一条件：
 *   最近被点名查询（已登记需求的工单关联的会话）；`need` 或 `issue` 标签对应最近被查询的需求（已登记的需求）；
 *   带 `need` 或 `issue` 标签且最近活动在 `recentActivityMs`（默认 3 天）内。
 * - Provider 已停用或不可用的会话不订阅、不补读，会话事实标 `providerUnavailable`。
 * - 同一个会话的同一种失败，日志只记一次。
 * - 对每个被跟踪的会话订阅时间线：任何事件更新最后活动时间；`todo` 条目替换待办缓存；失败的工具调用按
 *   “工具名 + 错误哈希”累计连续次数（不保存原文）；完成的压缩记时间。
 * - 开始跟踪、订阅恢复、时间线替换和回退时，从尾部向前补读，最多 3 页，
 *   找到最近的待办就停。
 * - 一轮结束（`agent.turn.after`）时读尾部 1 页，取最后一条回复的第一段，最多 200 字。
 * - 订阅数有上限，超出时只跟踪正在运行和最近活动的会话；其余会话仍有基础事实，只是没有待办和时间线活动。
 * - 只放内存，不写盘。
 */

/** 采集需要的会话快照字段（Paseo AgentSnapshotPayload 的子集）。 */
export interface TrackedAgent {
  id: string;
  title: string | null;
  provider: string;
  model: string | null;
  labels?: Record<string, string>;
  workspaceId?: string | null;
  status: string;
  archivedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  activeTurn?: { turnId: string; startedAt: string | null } | null;
  backgroundWork?: { count: number; runningCount?: number } | null;
  pendingPermissions?: readonly { id: string; kind?: string; name?: string; title?: string | null }[];
  lastUsage?: { inputTokens?: number; contextWindowUsedTokens?: number; contextWindowMaxTokens?: number } | null;
  internal?: boolean;
  background?: boolean;
}

/** 时间线条目（只读用到的字段）。 */
export interface TimelineItemLike {
  type: string;
  [key: string]: unknown;
}

/** 时间线订阅送来的事件。 */
export type TimelineEvent =
  | { kind: 'stream'; event: { type: string; item?: TimelineItemLike; turnId?: string }; timestamp: string }
  | { kind: 'restored' }
  | { kind: 'replacement' }
  | { kind: 'rewind' }
  | { kind: 'error'; error: string };

export interface TimelinePage {
  /** 旧的在前。 */
  entries: { item: TimelineItemLike; timestamp: string; turnId?: string }[];
  /** 向前翻页用的游标；没有更早的条目时为 null。 */
  startCursor: unknown | null;
  hasOlder: boolean;
}

export interface TimelineHandle {
  ready: Promise<void>;
  release(): Promise<void>;
}

/** 采集器依赖的守护进程能力。模块用 Paseo 客户端实现，测试用假实现。 */
export interface SessionsPort {
  hostId(): Promise<string>;
  /** 本机已停用或不可用的 Provider 编号。读不到时抛错。 */
  unavailableProviders(): Promise<ReadonlySet<string>>;
  modelWindow(provider: string, model: string): Promise<number | undefined>;
  /** 订阅本机会话列表：先给一次全量，之后给增删。返回取消函数。 */
  watchAgents(handlers: {
    snapshot(agents: TrackedAgent[]): void;
    upsert(agent: TrackedAgent): void;
    remove(agentId: string): void;
  }): Promise<() => Promise<void> | void>;
  /** 按编号读一个会话（包括已归档）；不存在时为 null。 */
  fetchAgent(agentId: string): Promise<TrackedAgent | null>;
  subscribeTimeline(agentId: string, handler: (event: TimelineEvent) => void): TimelineHandle;
  fetchTimeline(agentId: string, options: { direction: 'tail' | 'before'; cursor?: unknown; limit: number }): Promise<TimelinePage>;
}

export interface CollectorOptions {
  /** 同时订阅时间线的会话数上限。 */
  maxSubscriptions: number;
  /** 只按标签跟踪的会话，最近活动要在这个时间窗内。默认 3 天。 */
  recentActivityMs?: number;
  now?: () => number;
  log?: (line: string) => void;
}

export const BACKFILL_PAGES = 3;
export const BACKFILL_PAGE_SIZE = 100;
export const LAST_REPLY_PAGE_SIZE = 20;
/** 被点名查询的会话、被查询的需求保持跟踪的时间。 */
export const WANTED_TTL_MS = 15 * 60_000;
/** 只按标签跟踪的会话默认的最近活动时间窗。 */
export const DEFAULT_RECENT_ACTIVITY_MS = 3 * 24 * 60 * 60_000;
/** 重读 Provider 可用状态的间隔。 */
export const PROVIDER_REFRESH_MS = 60_000;
/** 按报错判定 Provider 不可用的会话，过这么久再试。 */
export const UNAVAILABLE_RETRY_MS = 30 * 60_000;
/** 守护进程拒绝读写 Provider 已停用的会话时的报错。 */
const UNAVAILABLE_PROVIDER_ERROR = /unavailable provider/i;
/** “同一会话同一种失败只记一次”的记录上限。 */
const MAX_LOGGED_FAILURES = 1_000;
/** 没有被跟踪、也不在会话列表中的会话缓存上限。 */
const MAX_CACHE = 300;
/** `facts` 为没有缓存的会话补读时最多等待的时间。 */
const FACTS_BACKFILL_WAIT_MS = 3_000;
const MAX_COMPACTIONS = 10;
/** 已归档会话的快照缓存时间。归档后快照几乎不变，不必每次都重读。 */
export const ARCHIVED_CACHE_MS = 5 * 60_000;
/** 云端会话 Provider 不推送待办条目。 */
export const CLOUD_SESSION_PROVIDER = 'cloud-session';

interface TimelineCache {
  lastEventAt: string | null;
  todo: SessionTodo | null;
  failureStreak: FailureStreak | null;
  compactions: string[];
  lastReply: { text: string; at: string } | null;
  /** 已做过补读（成功或失败都算），避免查询时反复补读。 */
  backfilled: boolean;
  /** 最近计入失败次数的工具调用编号，同一调用的重复事件只计一次。 */
  failedCallIds: string[];
}

interface Tracked {
  handle: TimelineHandle;
  /** 订阅出错后为 true，下次整理时重新订阅。 */
  dead: boolean;
}

const emptyCache = (): TimelineCache => ({ lastEventAt: null, todo: null, failureStreak: null, compactions: [], lastReply: null, backfilled: false, failedCallIds: [] });

/** 错误文字的哈希，只用来比较是否相同。 */
export function errorHash(error: unknown): string {
  let text: string;
  try { text = typeof error === 'string' ? error : JSON.stringify(error) ?? ''; } catch { text = String(error); }
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** 把时间线 `todo` 条目转成契约结构。Provider 没给 `status` 时（ACP），只按 completed 区分，`hasProgressState=false`。 */
export function normalizeTodo(item: TimelineItemLike, at: string): SessionTodo | null {
  if (item.type !== 'todo' || !Array.isArray(item.items)) return null;
  const raw = item.items as { text?: unknown; completed?: unknown; status?: unknown; activeForm?: unknown }[];
  const hasProgressState = raw.some(entry => typeof entry?.status === 'string');
  const items = raw.flatMap(entry => {
    const text = typeof entry?.text === 'string' ? entry.text.trim() : '';
    if (!text) return [];
    const status = entry.status === 'in_progress' || entry.status === 'completed' || entry.status === 'pending'
      ? entry.status
      : entry.completed === true ? 'completed' : 'pending';
    const activeForm = typeof entry.activeForm === 'string' && entry.activeForm.trim() ? entry.activeForm.trim() : undefined;
    return [{ text, status, ...(activeForm ? { activeForm } : {}) } as SessionTodo['items'][number]];
  });
  return { items, at, hasProgressState };
}

/** 没有实际文字的行：分隔线（`---`、`***`、`___`）、只有标题符号的行、代码围栏行。 */
const NON_TEXT_LINE = /^\s*(?:(?:[-*_]\s*){3,}|#{1,6}|(?:`{3,}|~{3,}).*)\s*$/;

/** 最后回复中第一段有实际文字的内容，最多 200 字。跳过空行、分隔线、只有标题符号的行和代码围栏行。 */
export function firstParagraph(text: string): string {
  const lines: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const blank = !line.trim() || NON_TEXT_LINE.test(line);
    if (!blank) lines.push(line);
    else if (lines.length) break;
  }
  const paragraph = lines.join(' ').replace(/\s+/g, ' ').trim();
  const chars = [...paragraph];
  return chars.length > TASK_OVERVIEW_LIMITS.lastReplyChars ? `${chars.slice(0, TASK_OVERVIEW_LIMITS.lastReplyChars - 1).join('')}…` : paragraph;
}

const later = (a: string | null, b: string | null): string | null => (!a ? b : !b ? a : a >= b ? a : b);

/**
 * 上下文：有窗口占用时来源为 provider；只有输入 token 时为 estimate-input；都没有时为 unknown。
 * unknown 时区分原因：有用量记录但没有 token 数为 not-reported（Provider 不报告用量）；
 * 没有用量记录为 no-data（本轮结束前暂时没有数据，例如守护进程重启后）。
 */
export function contextOf(usage: TrackedAgent['lastUsage'], modelWindow?: number): SessionContext {
  if (usage?.contextWindowUsedTokens !== undefined && usage.contextWindowUsedTokens >= 0) {
    const reported = usage.contextWindowMaxTokens;
    const maxTokens = reported !== undefined && Number.isFinite(reported) && reported > 0 ? reported : modelWindow;
    return { source: 'provider', usedTokens: usage.contextWindowUsedTokens,
      ...(maxTokens !== undefined && Number.isFinite(maxTokens) && maxTokens > 0 ? { maxTokens } : {}) };
  }
  if (usage?.inputTokens !== undefined && usage.inputTokens >= 0) return { source: 'estimate-input', usedTokens: usage.inputTokens };
  return { source: 'unknown', unknownReason: usage ? 'not-reported' : 'no-data' };
}

/**
 * 是否在运行：只看状态和当前这一轮。后台任务（例如等 CI 的监视进程）不算，
 * 否则会话在等 CI 时会被判为“卡住”。
 */
export function isWorking(agent: Pick<TrackedAgent, 'status' | 'activeTurn'>): boolean {
  if (agent.status === 'error' || agent.status === 'closed') return false;
  return agent.status === 'running' || agent.status === 'initializing' || Boolean(agent.activeTurn);
}

/** 由会话快照和时间线缓存组成会话事实。 */
export function buildSessionFacts(agent: TrackedAgent, cache: TimelineCache | undefined, input: { hostId: string; nowIso: string; tracked: boolean; providerUnavailable?: boolean; modelWindow?: number }): TaskOverviewSessionFacts {
  const pending = agent.pendingPermissions ?? [];
  const toPending = (request: (typeof pending)[number]) => ({ id: request.id, title: [...(request.title || request.name || '待处理请求')].slice(0, 120).join('') });
  let lastActivityAt: string | null;
  let activitySource: TaskOverviewSessionFacts['activitySource'];
  if (input.tracked && cache?.lastEventAt) { lastActivityAt = cache.lastEventAt; activitySource = 'timeline'; }
  else if (agent.activeTurn?.startedAt) { lastActivityAt = later(agent.activeTurn.startedAt, cache?.lastEventAt ?? null); activitySource = 'active-turn'; }
  else { lastActivityAt = later(agent.updatedAt, cache?.lastEventAt ?? null); activitySource = 'updated-at'; }
  return {
    agentId: agent.id,
    hostId: input.hostId,
    title: agent.title,
    provider: agent.provider,
    model: agent.model,
    labels: { ...(agent.labels ?? {}) },
    workspaceId: agent.workspaceId ?? null,
    status: agent.status,
    working: isWorking(agent),
    archivedAt: agent.archivedAt ?? null,
    createdAt: agent.createdAt,
    lastActivityAt,
    activitySource,
    activeTurnStartedAt: agent.activeTurn?.startedAt ?? null,
    pendingPermissions: pending.filter(request => request.kind !== 'question').map(toPending),
    pendingQuestions: pending.filter(request => request.kind === 'question').map(toPending),
    todo: agent.provider === CLOUD_SESSION_PROVIDER ? null : cache?.todo ?? null,
    lastReply: cache?.lastReply ?? null,
    failureStreak: cache?.failureStreak ?? null,
    compactions: [...(cache?.compactions ?? [])],
    context: contextOf(agent.lastUsage, input.modelWindow),
    collectedAt: input.nowIso,
    ...(input.providerUnavailable ? { providerUnavailable: true } : {}),
  };
}

/** 会话是否还在用：未归档、未关闭、不是隐藏的内部会话。 */
export function isLive(agent: TrackedAgent): boolean {
  return !agent.archivedAt && agent.status !== 'closed' && !agent.internal;
}

/** 是否带需求标签：还在用，带 need 或 issue 标签。是否跟踪还要看登记和最近活动，见 `SessionFactsCollector`。 */
export function isCandidate(agent: TrackedAgent): boolean {
  return isLive(agent) && Boolean(agent.labels?.need?.trim() || agent.labels?.issue?.trim());
}

export class SessionFactsCollector {
  private readonly agents = new Map<string, TrackedAgent>();
  private readonly cache = new Map<string, TimelineCache>();
  private readonly tracked = new Map<string, Tracked>();
  private readonly wanted = new Map<string, number>();
  /** 最近被查询的需求（已登记的需求）：需求键 → 到期时间。 */
  private readonly registeredNeeds = new Map<string, number>();
  /** Provider 快照中已停用或不可用的 Provider；没读到时为空。 */
  private unavailableProviderIds: ReadonlySet<string> = new Set();
  private providersReadAt: number | null = null;
  private providersReading: Promise<void> | null = null;
  /** 按报错判定 Provider 不可用的会话：编号 → 重试时间。 */
  private readonly unavailableAgents = new Map<string, number>();
  /** 已记过日志的“失败种类:会话编号”。 */
  private readonly loggedFailures = new Set<string>();
  private lastOverflowLogged: number | null = null;
  private readonly backfills = new Map<string, Promise<void>>();
  /** 不在会话列表中的已归档会话：编号 → 快照和读取时间。 */
  private readonly archived = new Map<string, { agent: TrackedAgent; at: number }>();
  private readonly pending = new Set<Promise<unknown>>();
  private hostIdValue: string | null = null;
  private stopWatching: (() => Promise<void> | void) | null = null;
  private started: Promise<void> | null = null;
  private stopped = false;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  private readonly port: SessionsPort;
  private readonly options: CollectorOptions;

  constructor(port: SessionsPort, options: CollectorOptions) {
    this.port = port;
    this.options = options;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
  }

  /** 开始订阅会话列表。重复调用返回同一个结果。 */
  start(): Promise<void> {
    this.started ??= (async () => {
      this.hostIdValue = await this.port.hostId();
      if (this.stopped) return;
      await this.refreshProviders();
      if (this.stopped) return;
      const stop = await this.port.watchAgents({
        snapshot: agents => {
          if (this.stopped) return;
          const listed = new Set(agents.map(agent => agent.id));
          for (const id of [...this.agents.keys()]) if (!listed.has(id)) this.agents.delete(id);
          for (const agent of agents) this.agents.set(agent.id, agent);
          this.reconcile();
        },
        upsert: agent => {
          if (this.stopped) return;
          this.agents.set(agent.id, agent);
          this.reconcile();
        },
        remove: agentId => {
          if (this.stopped) return;
          this.agents.delete(agentId);
          this.reconcile();
        },
      });
      if (this.stopped) { await stop(); return; }
      this.stopWatching = stop;
    })();
    return this.started;
  }

  private rememberArchived(agent: TrackedAgent, at: number) {
    this.archived.delete(agent.id);
    this.archived.set(agent.id, { agent, at });
    // 按写入顺序删掉最旧的，最多保留 MAX_CACHE 个。
    while (this.archived.size > MAX_CACHE) this.archived.delete(this.archived.keys().next().value!);
  }

  /** 读 Provider 快照。读不到时记一次日志，按全部可用处理，靠报错判定兜底。 */
  private refreshProviders(): Promise<void> {
    this.providersReading ??= (async () => {
      try {
        this.unavailableProviderIds = new Set(await this.port.unavailableProviders());
      } catch (error) {
        this.logOnce('providers', 'local', `读取 Provider 状态失败：${errorText(error)}`);
      } finally {
        this.providersReadAt = this.now();
        this.providersReading = null;
      }
    })();
    return this.providersReading;
  }

  /** 会话的 Provider 是否已停用或不可用。 */
  private providerUnavailable(agent: TrackedAgent, nowMs: number): boolean {
    if (this.unavailableProviderIds.has(agent.provider)) return true;
    const until = this.unavailableAgents.get(agent.id);
    if (until === undefined) return false;
    if (until > nowMs) return true;
    this.unavailableAgents.delete(agent.id);
    return false;
  }

  /** 读写时间线失败：报错是 Provider 不可用时标记会话，不记日志；其他失败同一会话同一种只记一次。 */
  private onFailure(agentId: string, kind: string, label: string, error: unknown): void {
    const text = errorText(error);
    if (UNAVAILABLE_PROVIDER_ERROR.test(text)) {
      this.unavailableAgents.set(agentId, this.now() + UNAVAILABLE_RETRY_MS);
      return;
    }
    this.logOnce(kind, agentId, `${label}（会话 ${agentId}）：${text}`);
  }

  private logOnce(kind: string, id: string, line: string): void {
    const key = `${kind}:${id}`;
    if (this.loggedFailures.has(key)) return;
    this.loggedFailures.add(key);
    // 按写入顺序删掉最旧的。
    while (this.loggedFailures.size > MAX_LOGGED_FAILURES) this.loggedFailures.delete(this.loggedFailures.values().next().value!);
    this.log(line);
  }

  /** 被跟踪的会话编号（测试和状态显示用）。 */
  trackedIds(): string[] {
    return [...this.tracked.keys()];
  }

  /**
   * 本机会话事实。`agentIds` 中本机找不到的编号放进 `missing`；`need` 给出时，再加上带这个 need 标签的本机会话。
   * 点名查询的会话在 15 分钟内保持跟踪。
   */
  async facts(query: { agentIds?: readonly string[]; need?: string }): Promise<SessionFactsOutput> {
    await this.start();
    const nowMs = this.now();
    const ids = new Set(query.agentIds ?? []);
    if (query.need) {
      this.registeredNeeds.set(query.need, nowMs + WANTED_TTL_MS);
      for (const agent of this.agents.values()) {
        if (!agent.archivedAt && (agent.labels?.need === query.need || agent.labels?.issue === query.need)) ids.add(agent.id);
      }
    }
    const missing: string[] = [];
    const found: TrackedAgent[] = [];
    await Promise.all([...ids].map(async id => {
      let agent = this.agents.get(id) ?? null;
      if (!agent) {
        const cached = this.archived.get(id);
        if (cached && nowMs - cached.at < ARCHIVED_CACHE_MS) agent = cached.agent;
        else {
          try { agent = await this.port.fetchAgent(id); } catch { agent = null; }
          if (agent?.archivedAt) this.rememberArchived(agent, nowMs);
          else this.archived.delete(id);
        }
      }
      if (!agent) { missing.push(id); return; }
      found.push(agent);
    }));
    for (const id of query.agentIds ?? []) if (this.agents.has(id)) this.wanted.set(id, nowMs + WANTED_TTL_MS);
    this.reconcile();
    // 没有缓存的会话（关闭、归档或超出订阅上限）补读一次待办，最多等 3 秒。
    const backfills = found.filter(agent => !this.cache.get(agent.id)?.backfilled && agent.provider !== CLOUD_SESSION_PROVIDER
      && !this.providerUnavailable(agent, nowMs)).map(agent => this.backfill(agent.id));
    if (backfills.length) await Promise.race([Promise.allSettled(backfills), new Promise(resolve => { const timer = setTimeout(resolve, FACTS_BACKFILL_WAIT_MS); timer.unref?.(); })]);
    const nowIso = new Date(this.now()).toISOString();
    const hostId = this.hostIdValue ?? 'local';
    found.sort((a, b) => a.id.localeCompare(b.id));
    missing.sort();
    const sessions = await Promise.all(found.map(async agent => {
      const providerUnavailable = this.providerUnavailable(agent, nowMs);
      const context = contextOf(agent.lastUsage);
      const modelWindow = !providerUnavailable && isLive(agent) && agent.model && context.source === 'provider' && context.maxTokens === undefined
        ? await this.port.modelWindow(agent.provider, agent.model)
        : undefined;
      return buildSessionFacts(agent, this.cache.get(agent.id), {
        hostId, nowIso, tracked: this.tracked.has(agent.id) && !this.tracked.get(agent.id)!.dead, providerUnavailable, modelWindow,
      });
    }));
    return { hostId, collectedAt: nowIso, sessions, missing };
  }

  /** 一轮结束：读尾部 1 页，记下最后一条回复的第一段。 */
  async onTurnEnded(agentId: string, turnId: string | null): Promise<void> {
    if (this.stopped || !this.tracked.has(agentId)) return;
    const cache = this.cacheOf(agentId);
    const task = (async () => {
      const page = await this.port.fetchTimeline(agentId, { direction: 'tail', limit: LAST_REPLY_PAGE_SIZE });
      if (this.stopped || this.cache.get(agentId) !== cache) return;
      for (let index = page.entries.length - 1; index >= 0; index -= 1) {
        const entry = page.entries[index]!;
        if (entry.item.type !== 'assistant_message' || typeof entry.item.text !== 'string') continue;
        if (turnId && entry.turnId && entry.turnId !== turnId) continue;
        const text = firstParagraph(entry.item.text);
        if (text) cache.lastReply = { text, at: entry.timestamp };
        break;
      }
      const newest = page.entries.at(-1)?.timestamp ?? null;
      cache.lastEventAt = later(cache.lastEventAt, newest);
    })().catch(error => this.onFailure(agentId, 'last-reply', '读取最后回复失败', error));
    await this.track(task);
  }

  /** 停止全部订阅。不等待超过 2 秒，避免拖住插件停止。 */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    const releases: Promise<unknown>[] = [];
    for (const [, entry] of this.tracked) releases.push(entry.handle.release().catch(() => {}));
    this.tracked.clear();
    if (this.stopWatching) releases.push(Promise.resolve().then(() => this.stopWatching?.()).catch(() => {}));
    releases.push(...this.pending);
    await Promise.race([Promise.allSettled(releases), new Promise(resolve => { const timer = setTimeout(resolve, 2_000); timer.unref?.(); })]);
    this.agents.clear();
    this.cache.clear();
    this.wanted.clear();
    this.registeredNeeds.clear();
    this.unavailableAgents.clear();
  }

  /**
   * 是否跟踪：还在用、Provider 可用，并满足任一条件：被点名查询；标签对应已登记的需求；带标签且最近活动在时间窗内。
   */
  private shouldTrack(agent: TrackedAgent, nowMs: number, recency: (agent: TrackedAgent) => string): boolean {
    if (!isLive(agent) || this.providerUnavailable(agent, nowMs)) return false;
    if (this.wanted.has(agent.id)) return true;
    if (!isCandidate(agent)) return false;
    const need = agent.labels?.need?.trim();
    const issue = agent.labels?.issue?.trim();
    if ((need && this.registeredNeeds.has(need)) || (issue && this.registeredNeeds.has(issue))) return true;
    if (isWorking(agent)) return true;
    const last = Date.parse(recency(agent));
    return Number.isFinite(last) && nowMs - last <= (this.options.recentActivityMs ?? DEFAULT_RECENT_ACTIVITY_MS);
  }

  /** 按跟踪条件和上限整理订阅：新增的开始订阅并补读，移出的释放订阅。 */
  private reconcile(): void {
    if (this.stopped) return;
    const nowMs = this.now();
    for (const [id, until] of this.wanted) if (until <= nowMs) this.wanted.delete(id);
    for (const [need, until] of this.registeredNeeds) if (until <= nowMs) this.registeredNeeds.delete(need);
    if (this.providersReadAt !== null && nowMs - this.providersReadAt >= PROVIDER_REFRESH_MS && !this.providersReading) {
      const before = [...this.unavailableProviderIds].sort().join(',');
      void this.track(this.refreshProviders().then(() => {
        if ([...this.unavailableProviderIds].sort().join(',') !== before) this.reconcile();
      }));
    }
    const recency = (agent: TrackedAgent) => later(this.cache.get(agent.id)?.lastEventAt ?? null, agent.activeTurn?.startedAt ?? agent.updatedAt) ?? '';
    const candidates = [...this.agents.values()].filter(agent => this.shouldTrack(agent, nowMs, recency));
    candidates.sort((a, b) => Number(isWorking(b)) - Number(isWorking(a)) || recency(b).localeCompare(recency(a)) || a.id.localeCompare(b.id));
    const desired = new Set(candidates.slice(0, Math.max(0, this.options.maxSubscriptions)).map(agent => agent.id));
    // 超出上限的提示只在候选数变化时记一次，避免每次会话更新都刷日志。
    const overflow = candidates.length > desired.size ? candidates.length : null;
    if (overflow !== null && overflow !== this.lastOverflowLogged) this.log(`任务概览：${overflow} 个候选会话超过订阅上限 ${this.options.maxSubscriptions}，只跟踪最近活动的会话`);
    this.lastOverflowLogged = overflow;

    for (const [id, entry] of [...this.tracked]) {
      if (desired.has(id) && !entry.dead) continue;
      this.tracked.delete(id);
      void this.track(entry.handle.release().catch(() => {}));
    }
    for (const id of desired) {
      if (this.tracked.has(id)) continue;
      this.subscribe(id);
    }
    this.pruneCache();
  }

  private subscribe(agentId: string): void {
    const entry: Tracked = { handle: { ready: Promise.resolve(), release: async () => {} }, dead: false };
    this.tracked.set(agentId, entry);
    const handle = this.port.subscribeTimeline(agentId, event => this.onTimelineEvent(agentId, event, entry));
    entry.handle = handle;
    handle.ready.then(() => this.backfill(agentId, true), error => { entry.dead = true; this.onFailure(agentId, 'subscribe', '订阅时间线失败', error); }).catch(() => {});
  }

  private onTimelineEvent(agentId: string, event: TimelineEvent, entry: Tracked): void {
    if (this.stopped || this.tracked.get(agentId) !== entry) return;
    if (event.kind === 'error') { entry.dead = true; this.onFailure(agentId, 'subscribe', '时间线订阅出错', event.error); return; }
    if (event.kind === 'restored' || event.kind === 'replacement') { void this.backfill(agentId, true); return; }
    if (event.kind === 'rewind') {
      this.cache.delete(agentId);
      this.backfills.delete(agentId);
      void this.backfill(agentId, true);
      return;
    }
    const cache = this.cacheOf(agentId);
    cache.lastEventAt = later(cache.lastEventAt, event.timestamp);
    if (event.event.type === 'turn_started') { cache.failureStreak = null; return; }
    if (event.event.type !== 'timeline' || !event.event.item) return;
    applyItem(cache, event.event.item, event.timestamp);
  }

  /** 从尾部向前补读，最多 3 页；找到最近的待办就停。`force` 为 true 时即使做过也再补读。 */
  private backfill(agentId: string, force = false): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (!force && this.cache.get(agentId)?.backfilled) return Promise.resolve();
    const running = this.backfills.get(agentId);
    if (running) return running;
    const cache = this.cacheOf(agentId);
    const task = (async () => {
      let cursor: unknown = undefined;
      let foundTodo = false;
      const compactions: string[] = [];
      let newest: string | null = null;
      for (let page = 0; page < BACKFILL_PAGES && !foundTodo; page += 1) {
        const result = await this.port.fetchTimeline(agentId, page === 0 ? { direction: 'tail', limit: BACKFILL_PAGE_SIZE } : { direction: 'before', cursor, limit: BACKFILL_PAGE_SIZE });
        if (this.stopped || this.cache.get(agentId) !== cache) return;
        newest ??= result.entries.at(-1)?.timestamp ?? null;
        for (let index = result.entries.length - 1; index >= 0; index -= 1) {
          const entry = result.entries[index]!;
          if (entry.item.type === 'compaction' && entry.item.status === 'completed') compactions.push(entry.timestamp);
          if (!foundTodo && entry.item.type === 'todo') {
            const todo = normalizeTodo(entry.item, entry.timestamp);
            if (todo && (!cache.todo || cache.todo.at <= todo.at)) cache.todo = todo;
            foundTodo = true;
          }
        }
        if (!result.hasOlder || result.startCursor === null) break;
        cursor = result.startCursor;
      }
      cache.lastEventAt = later(cache.lastEventAt, newest);
      cache.compactions = mergeTimes(cache.compactions, compactions);
    })().catch(error => {
      if (this.cache.get(agentId) === cache) this.onFailure(agentId, 'backfill', '补读时间线失败', error);
    }).finally(() => {
      if (this.backfills.get(agentId) === task) this.backfills.delete(agentId);
      if (!this.stopped && this.cache.get(agentId) === cache) cache.backfilled = true;
    });
    this.backfills.set(agentId, task);
    void this.track(task);
    return task;
  }

  private cacheOf(agentId: string): TimelineCache {
    let cache = this.cache.get(agentId);
    if (!cache) { cache = emptyCache(); this.cache.set(agentId, cache); }
    return cache;
  }

  /** 不在会话列表中、也没有被跟踪的缓存超过上限时，删除最旧的。 */
  private pruneCache(): void {
    const loose = [...this.cache.entries()].filter(([id]) => !this.tracked.has(id) && !this.agents.has(id));
    if (this.cache.size <= MAX_CACHE || loose.length === 0) return;
    loose.sort((a, b) => (a[1].lastEventAt ?? '').localeCompare(b[1].lastEventAt ?? ''));
    for (const [id] of loose.slice(0, this.cache.size - MAX_CACHE)) this.cache.delete(id);
  }

  private async track<T>(promise: Promise<T>): Promise<T> {
    this.pending.add(promise);
    try { return await promise; } finally { this.pending.delete(promise); }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 把一条时间线条目应用到缓存。 */
function applyItem(cache: TimelineCache, item: TimelineItemLike, at: string): void {
  if (item.type === 'todo') {
    const todo = normalizeTodo(item, at);
    if (todo) cache.todo = todo;
    return;
  }
  if (item.type === 'compaction') {
    if (item.status === 'completed') cache.compactions = mergeTimes(cache.compactions, [at]);
    return;
  }
  if (item.type !== 'tool_call' || typeof item.name !== 'string') return;
  if (item.status === 'failed') {
    const callId = typeof item.callId === 'string' ? item.callId : null;
    if (callId && cache.failedCallIds.includes(callId)) return;
    if (callId) cache.failedCallIds = [...cache.failedCallIds, callId].slice(-20);
    const hash = errorHash(item.error);
    const streak = cache.failureStreak;
    cache.failureStreak = streak && streak.toolName === item.name && streak.errorHash === hash
      ? { ...streak, count: streak.count + 1, lastAt: at }
      : { toolName: item.name, errorHash: hash, count: 1, lastAt: at };
  } else if (item.status === 'completed' && cache.failureStreak?.toolName === item.name) {
    cache.failureStreak = null;
  }
}

function mergeTimes(existing: readonly string[], added: readonly string[]): string[] {
  const all = [...new Set([...existing, ...added])].sort();
  return all.slice(-MAX_COMPACTIONS);
}
