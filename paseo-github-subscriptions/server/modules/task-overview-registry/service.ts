import {
  TASK_OVERVIEW_LIMITS,
  type GetInput,
  type PrFacts,
  type RegisterInput,
  type TaskOverviewEvent,
  type TaskOverviewNeedFile,
  type TaskOverviewThresholds,
  type TaskOverviewView,
  type UpdateInput,
} from '../../../shared/task-overview.ts';
import { buildTaskOverviewView, emptyTaskOverviewView } from '../../../shared/task-overview-derive.ts';
import { appendEvents, diffTaskOverviewViews, eventsSince } from '../../../shared/task-overview-events.ts';
import { nextLastStage } from '../../../shared/task-overview-stage.ts';
import type { WorkspaceRoles } from '../../core/session-roles.ts';
import { summarizeError } from '../../core/modules.ts';
import { checkCaller, type SessionRef } from './access.ts';
import { applyRegister, applyUpdate, ToolRejection, type WriteContext } from './apply.ts';
import type { CollectedFacts } from './collect.ts';
import { formatOverviewMarkdown } from './markdown.ts';
import { NeedFileCorruptError, type NeedStore } from './store.ts';

/** 读到的会话：工具调用方或主会话。 */
export type SessionInfo = SessionRef & { archivedAt?: string | null };

export interface RegistryPorts {
  now(): number;
  selfHostId(): Promise<string>;
  readRoles(): Promise<WorkspaceRoles>;
  /** 工作区里是否有未归档、带 `role=main` 标签的会话。 */
  hasMainSession(workspaceId: string): Promise<boolean>;
  workspaceTitle(workspaceId: string): Promise<string | null>;
  readSession(agentId: string): Promise<SessionInfo | null>;
  collect(file: TaskOverviewNeedFile): Promise<CollectedFacts>;
  prs(): ReadonlyMap<string, PrFacts>;
  sendMessage(agentId: string, text: string): Promise<void>;
  log(line: string): void;
}

export interface ToolReply { text: string; isError?: boolean }

type Push = (view: TaskOverviewView) => Promise<void> | void;
/** 每次推导出视图后通知（告警模块用）。`file` 是写完事件后的需求文件。 */
export type ViewListener = (event: { need: string; file: TaskOverviewNeedFile; view: TaskOverviewView }) => void;
type AlertRecords = TaskOverviewNeedFile['alerts'];
interface Watcher { push: Push; last: string | null }

const NOT_REGISTERED_MESSAGE = '主会话还没有登记任务概览。主会话调用 task_overview_register 登记后，这里显示需求和工单。';

/** 比较视图是否变化时去掉每次都会变的采集时间。 */
const comparable = (view: TaskOverviewView) => JSON.stringify({ ...view, collectedAt: '', hosts: view.hosts.map(host => ({ ...host, collectedAt: null })) });
const latestEvents = (events: readonly TaskOverviewEvent[]) => [...events].sort((a, b) => b.at.localeCompare(a.at)).slice(0, TASK_OVERVIEW_LIMITS.viewEvents);

/**
 * 模块 `taskOverview.registry` 的业务逻辑。不直接接触 Paseo 和文件系统以外的东西，全部经 `RegistryPorts`。
 */
export class RegistryService {
  private readonly store: NeedStore;
  private readonly ports: RegistryPorts;
  private thresholds: TaskOverviewThresholds;
  /** 工作区 → 需求键（最近一次读到的需求文件）。 */
  private readonly byWorkspace = new Map<string, string>();
  /** 需求键 → 上一次视图，用来比较生成事件。 */
  private readonly lastViews = new Map<string, TaskOverviewView>();
  private readonly builds = new Map<string, Promise<TaskOverviewView>>();
  private readonly watchers = new Map<string, Set<Watcher>>();
  private readonly tasks = new Set<Promise<unknown>>();
  private readonly viewListeners = new Set<ViewListener>();
  private stopped = false;

  constructor(store: NeedStore, ports: RegistryPorts, thresholds: TaskOverviewThresholds) {
    this.store = store;
    this.ports = ports;
    this.thresholds = thresholds;
  }

  private iso() { return new Date(this.ports.now()).toISOString(); }

  private track<T>(task: Promise<T>): Promise<T> {
    this.tasks.add(task);
    void task.finally(() => this.tasks.delete(task)).catch(() => {});
    return task;
  }

  // -------------------------------------------------------------------------
  // 需求文件与工作区
  // -------------------------------------------------------------------------

  /** 重新扫描需求目录，更新工作区索引。损坏的文件跳过（保留旧索引）。 */
  async scan(): Promise<string[]> {
    const needs = await this.store.needs();
    const latest = new Map<string, { need: string; at: string }>();
    for (const need of needs) {
      let file: TaskOverviewNeedFile | null;
      try { file = await this.store.read(need); } catch { continue; }
      if (!file) continue;
      const known = latest.get(file.workspaceId);
      if (!known || known.at < file.updatedAt) latest.set(file.workspaceId, { need, at: file.updatedAt });
    }
    for (const [workspaceId, need] of [...this.byWorkspace]) if (!needs.includes(need)) this.byWorkspace.delete(workspaceId);
    for (const [workspaceId, entry] of latest) this.byWorkspace.set(workspaceId, entry.need);
    return needs;
  }

  async needOfWorkspace(workspaceId: string): Promise<string | null> {
    await this.scan();
    return this.byWorkspace.get(workspaceId) ?? null;
  }

  /**
   * 没有需求文件的工作区：有未归档、带 `role=main` 标签的会话，或者工作区已置顶（主会话独占置顶工作区），
   * 都算主会话工作区，返回 `not-registered`；两者都不满足才返回 `no-main`。
   */
  private async unregisteredView(workspaceId: string): Promise<TaskOverviewView> {
    const nowMs = this.ports.now();
    let main: boolean;
    try { main = await this.ports.hasMainSession(workspaceId); }
    catch (error) { return emptyTaskOverviewView({ workspaceId, status: 'error', message: `无法读取工作区的会话：${summarizeError(error)}`, nowMs }); }
    if (main) return emptyTaskOverviewView({ workspaceId, status: 'not-registered', message: NOT_REGISTERED_MESSAGE, nowMs });
    let roles: WorkspaceRoles;
    try { roles = await this.ports.readRoles(); }
    catch (error) { return emptyTaskOverviewView({ workspaceId, status: 'error', message: `无法确定工作区是否置顶：${summarizeError(error)}`, nowMs }); }
    return roles.pinned.has(workspaceId)
      ? emptyTaskOverviewView({ workspaceId, status: 'not-registered', message: NOT_REGISTERED_MESSAGE, nowMs })
      : emptyTaskOverviewView({ workspaceId, status: 'no-main', message: '这个工作区没有主会话', nowMs });
  }

  // -------------------------------------------------------------------------
  // 视图
  // -------------------------------------------------------------------------

  async view(workspaceId: string): Promise<TaskOverviewView> {
    const need = await this.needOfWorkspace(workspaceId);
    if (!need) return this.unregisteredView(workspaceId);
    try { return await this.build(need); }
    catch (error) {
      return emptyTaskOverviewView({ workspaceId, status: 'error', message: error instanceof NeedFileCorruptError ? error.message : `任务概览读取失败：${summarizeError(error)}`, nowMs: this.ports.now() });
    }
  }

  /** 同一需求的推导串行执行，前一次结束后再开始，事件比较不会重复。 */
  build(need: string): Promise<TaskOverviewView> {
    const previous = this.builds.get(need) ?? Promise.resolve(null);
    const next = previous.catch(() => null).then(() => this.buildOnce(need));
    this.builds.set(need, next);
    void next.finally(() => { if (this.builds.get(need) === next) this.builds.delete(need); }).catch(() => {});
    return this.track(next);
  }

  private async buildOnce(need: string): Promise<TaskOverviewView> {
    const file = await this.store.read(need);
    if (!file) throw new Error(`需求 ${need} 没有登记`);
    const [collected, workspaceTitle] = await Promise.all([
      this.ports.collect(file),
      this.ports.workspaceTitle(file.workspaceId).catch(() => null),
    ]);
    const nowMs = this.ports.now();
    const view = buildTaskOverviewView({
      file, workspaceTitle, facts: collected.facts, factsNotes: collected.notes, prs: this.ports.prs(),
      hosts: collected.hosts, thresholds: this.thresholds, nowMs,
    });
    const previous = this.lastViews.get(need) ?? null;
    const events = diffTaskOverviewViews(previous, view, view.collectedAt);
    const lastStage = nextLastStage(view.stages.current, file.lastStage);
    this.lastViews.set(need, view);
    if ((events.length || lastStage !== file.lastStage) && !this.stopped) {
      try {
        const saved = await this.store.mutate(need, current => {
          if (!current) return { file: null, result: null };
          // 插件推导的写入不改 revision。
          const updated: TaskOverviewNeedFile = { ...current, events: appendEvents(current.events, events), lastStage: nextLastStage(view.stages.current, current.lastStage) };
          return { file: updated, result: updated };
        });
        if (saved) view.events = latestEvents(saved.events);
      } catch (error) {
        if (!this.stopped) this.ports.log(`任务概览事件写入失败（需求 ${need}）：${summarizeError(error)}`);
      }
    }
    if (!this.stopped) {
      const latest = this.store.cached(need) ?? file;
      for (const listener of this.viewListeners) {
        try { listener({ need, file: latest, view }); } catch (error) { this.ports.log(`任务概览视图监听出错：${summarizeError(error)}`); }
      }
    }
    return view;
  }

  /** 监听每次推导出的视图。返回撤销函数。 */
  onView(listener: ViewListener): () => void {
    this.viewListeners.add(listener);
    return () => { this.viewListeners.delete(listener); };
  }

  /**
   * 改写需求文件的 `alerts`（告警模块的已发送记录）。不改 `revision`；结果与原值相同时不写盘。
   * 需求文件不存在或损坏时抛错，调用方不要当作已记录。
   */
  async writeAlerts(need: string, change: (alerts: AlertRecords) => AlertRecords): Promise<AlertRecords> {
    return this.store.mutate(need, current => {
      if (!current) throw new Error(`需求 ${need} 没有登记`);
      const next = change({ ...current.alerts });
      if (JSON.stringify(next) === JSON.stringify(current.alerts)) return { file: null, result: current.alerts };
      return { file: { ...current, alerts: next }, result: next };
    });
  }

  // -------------------------------------------------------------------------
  // 订阅
  // -------------------------------------------------------------------------

  /** 订阅开始时先推完整视图，之后视图变化时推。 */
  async watch(workspaceId: string, push: Push, signal: AbortSignal): Promise<void> {
    const watcher: Watcher = { push, last: null };
    const set = this.watchers.get(workspaceId) ?? new Set<Watcher>();
    set.add(watcher);
    this.watchers.set(workspaceId, set);
    signal.addEventListener('abort', () => {
      set.delete(watcher);
      if (!set.size && this.watchers.get(workspaceId) === set) this.watchers.delete(workspaceId);
    }, { once: true });
    const view = await this.view(workspaceId);
    if (signal.aborted) return;
    watcher.last = comparable(view);
    await push(view);
  }

  watchedWorkspaces(): string[] {
    return [...this.watchers.keys()];
  }

  /** 重新推导一个工作区，有变化时推给它的订阅者。 */
  async refreshWorkspace(workspaceId: string): Promise<void> {
    const set = this.watchers.get(workspaceId);
    if (!set?.size || this.stopped) return;
    const view = await this.view(workspaceId);
    const text = comparable(view);
    for (const watcher of [...set]) {
      if (watcher.last === text) continue;
      watcher.last = text;
      try { await watcher.push(view); } catch { /* 订阅者已断开 */ }
    }
  }

  /** 后台推导全部需求，写事件。有订阅者的工作区顺带推送。 */
  async refreshAll(): Promise<void> {
    const needs = await this.scan();
    for (const need of needs) {
      if (this.stopped) return;
      const file = this.store.cached(need);
      if (!file || file.closedAt) continue;
      if (this.watchers.has(file.workspaceId)) await this.refreshWorkspace(file.workspaceId).catch(() => {});
      else await this.build(need).catch(error => { if (!this.stopped && !(error instanceof NeedFileCorruptError)) this.ports.log(`任务概览推导失败（需求 ${need}）：${summarizeError(error)}`); });
    }
  }

  private afterWrite(file: TaskOverviewNeedFile): void {
    this.byWorkspace.set(file.workspaceId, file.need);
    if (this.watchers.has(file.workspaceId)) void this.track(this.refreshWorkspace(file.workspaceId).catch(() => {}));
  }

  /** 全部需求登记的合并请求链接，给合并请求读取用。 */
  prUrls(): string[] {
    const urls = new Set<string>();
    for (const need of this.byWorkspace.values()) {
      const file = this.store.cached(need);
      for (const ticket of Object.values(file?.tickets ?? {})) if (ticket.prUrl) urls.add(ticket.prUrl);
    }
    return [...urls];
  }

  // -------------------------------------------------------------------------
  // 会话工具
  // -------------------------------------------------------------------------

  private async writeContext(caller: SessionInfo, need: string): Promise<WriteContext> {
    return { need, agentId: caller.agentId, workspaceId: caller.workspaceId, hostId: await this.ports.selfHostId(), at: this.iso() };
  }

  private reject(error: unknown): ToolReply {
    if (error instanceof ToolRejection || error instanceof NeedFileCorruptError) return { text: error.message, isError: true };
    return { text: `任务概览登记失败：${summarizeError(error)}`, isError: true };
  }

  async register(caller: SessionInfo | null, input: RegisterInput): Promise<ToolReply> {
    const check = checkCaller(caller, true);
    if (!check.ok) return { text: check.reason, isError: true };
    try {
      const context = await this.writeContext(caller!, check.need);
      // removeMissing 要知道哪些工单仍有活动会话关联，先在锁外读一次会话事实。
      let activeTickets = new Set<string>();
      if (input.removeMissing) {
        const current = await this.store.read(check.need);
        if (current) activeTickets = await this.ticketsWithActiveSessions(current);
      }
      const outcome = await this.store.mutate(check.need, current => {
        const result = applyRegister(current, input, context, key => activeTickets.has(key));
        return { file: result.file, result };
      });
      this.afterWrite(outcome.file);
      let unlinkedText = '';
      try {
        const view = await this.build(check.need);
        await this.refreshWorkspace(outcome.file.workspaceId).catch(() => {});
        unlinkedText = view.unlinked.length
          ? `。未关联任务的子会话：${view.unlinked.map(id => `${view.sessions.find(card => card.agentId === id)?.title ?? id}（${id}）`).join('、')}`
          : '。没有未关联任务的子会话';
      } catch (error) {
        unlinkedText = `。会话事实读取失败，未列出未关联的子会话：${summarizeError(error)}`;
      }
      const tickets = Object.values(outcome.file.tickets);
      const dependencies = tickets.reduce((sum, ticket) => sum + ticket.dependsOn.length, 0);
      const kept = outcome.kept.length ? `；仍有活动会话关联、未删除：${outcome.kept.join('、')}` : '';
      return { text: `已登记需求「${outcome.file.title}」：版本 ${outcome.file.revision}，工单 ${tickets.length} 项（新增 ${outcome.added}，删除 ${outcome.removed}${kept}），依赖 ${dependencies} 条${unlinkedText}` };
    } catch (error) {
      return this.reject(error);
    }
  }

  private async ticketsWithActiveSessions(file: TaskOverviewNeedFile): Promise<Set<string>> {
    const collected = await this.ports.collect(file);
    const view = buildTaskOverviewView({ file, workspaceTitle: null, facts: collected.facts, hosts: collected.hosts, thresholds: this.thresholds, nowMs: this.ports.now() });
    const active = new Set(view.sessions.filter(card => card.lifecycle === 'active' && card.state !== 'closed' && card.state !== 'archived').map(card => card.agentId));
    return new Set(view.tickets.filter(node => node.sessions.some(id => active.has(id))).map(node => node.key));
  }

  async update(caller: SessionInfo | null, input: UpdateInput): Promise<ToolReply> {
    const check = checkCaller(caller, true);
    if (!check.ok) return { text: check.reason, isError: true };
    try {
      const context = await this.writeContext(caller!, check.need);
      const outcome = await this.store.mutate(check.need, current => {
        const result = applyUpdate(current, input, context);
        return { file: result.duplicate ? null : result.file, result };
      });
      if (outcome.duplicate) return { text: `opId ${input.opId} 已处理过，未重复写入。上次结果：${outcome.result}` };
      this.afterWrite(outcome.file);
      return { text: outcome.result };
    } catch (error) {
      return this.reject(error);
    }
  }

  async get(caller: SessionInfo | null, input: GetInput): Promise<ToolReply> {
    const check = checkCaller(caller, false);
    if (!check.ok) return { text: check.reason, isError: true };
    try {
      const file = await this.store.read(check.need);
      if (!file) return { text: `需求 ${check.need} 还没有登记任务概览，请先调用 task_overview_register` };
      const view = await this.build(check.need);
      const events = this.store.cached(check.need)?.events ?? file.events;
      return { text: formatOverviewMarkdown(view, input, events) };
    } catch (error) {
      return this.reject(error);
    }
  }

  // -------------------------------------------------------------------------
  // 界面和复盘 RPC
  // -------------------------------------------------------------------------

  async events(need: string, since: string | undefined): Promise<{ need: string; events: TaskOverviewEvent[]; found: boolean }> {
    const file = await this.store.read(need);
    return file ? { need, events: eventsSince(file.events, since), found: true } : { need, events: [], found: false };
  }

  /** 记下本设备已为这个工作区自动选中过「任务概览」。没有登记的工作区返回 already，客户端不自动打开。 */
  async markExplorerDefault(workspaceId: string, deviceKey: string): Promise<{ already: boolean }> {
    const need = await this.needOfWorkspace(workspaceId);
    if (!need) return { already: true };
    const at = this.iso();
    const already = await this.store.mutate(need, current => {
      if (!current) return { file: null, result: true };
      if (current.explorerDefaults[deviceKey]) return { file: null, result: true };
      return { file: { ...current, explorerDefaults: { ...current.explorerDefaults, [deviceKey]: at } }, result: false };
    });
    return { already };
  }

  /** 界面“补关联”：只给主会话发消息，请它用工具登记，不改数据。 */
  async requestLink(workspaceId: string, agentId: string, ticket: string | undefined): Promise<{ sent: boolean; reason: string | null }> {
    const need = await this.needOfWorkspace(workspaceId);
    if (!need) return { sent: false, reason: '这个工作区没有登记任务概览' };
    const file = await this.store.read(need);
    if (!file) return { sent: false, reason: '这个工作区没有登记任务概览' };
    if (ticket && !file.tickets[ticket]) return { sent: false, reason: `工单 ${ticket} 不存在` };
    const main = await this.ports.readSession(file.mainAgentId).catch(() => null);
    if (!main) return { sent: false, reason: '本机找不到登记任务概览的主会话' };
    if (main.archivedAt) return { sent: false, reason: '登记任务概览的主会话已归档' };
    const child = await this.ports.readSession(agentId).catch(() => null);
    const name = child?.title ? `「${child.title}」（${agentId}）` : agentId;
    const target = ticket ? `工单「${file.tickets[ticket]!.title}」（${ticket}）` : '它所属的工单';
    const text = `【任务概览】用户请求补关联：子会话 ${name} 还没有关联任务。请确认后用 task_overview_update 的 ticket.link 把它关联到${target}；不属于本需求时不用处理。`;
    try {
      await this.ports.sendMessage(file.mainAgentId, text);
      return { sent: true, reason: null };
    } catch (error) {
      return { sent: false, reason: `发送失败：${summarizeError(error)}` };
    }
  }

  // -------------------------------------------------------------------------

  async stop(): Promise<void> {
    this.stopped = true;
    this.watchers.clear();
    this.viewListeners.clear();
    await Promise.allSettled([...this.tasks]);
    await this.store.stop();
  }
}
