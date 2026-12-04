import { randomUUID } from 'node:crypto';
import type { TaskOverviewNeedFile, TaskOverviewThresholds, TaskOverviewView } from '../../../shared/task-overview.ts';
import { summarizeError } from '../../core/modules.ts';
import { alertMessage, currentConditions, needYouEntries, recoveredKeys, type AlertCondition, type AlertSwitches, type NeedYouEntry } from './rules.ts';

/** 待办汇总读「需要你」用的服务（挂在 `MainServices.taskOverviewAlerts`）。 */
export interface TaskOverviewAlertsService {
  /** 本机全部需求中，主会话登记、仍未解除的「需要你」。 */
  needYou(): NeedYouEntry[];
}

type AlertRecords = TaskOverviewNeedFile['alerts'];
type QueuedAlert = NonNullable<AlertRecords[string]['queue']>;
type SessionStatus = { status: string; archivedAt?: string | null };

/** 发送超时后，守护进程仍可能接收请求。等待客户端发送请求超时之后再认定队列中没有该消息。 */
const UNKNOWN_QUEUE_WAIT_MS = 180_000;

function isInactive(session: SessionStatus): boolean {
  return Boolean(session.archivedAt) || session.status === 'closed';
}

/** 语音播报结果：played 已播放；unknown 回执未知（记为已尝试，不再自动重播）；skipped 没播（不在线、冷却中等），之后再试。 */
export type AnnounceOutcome = 'played' | 'unknown' | 'skipped';

export interface AlertsPort {
  now(): number;
  /** 从会话所在主机重读状态；读不到时不发新的上下文告警。 */
  readSession(agentId: string, hostId: string): Promise<SessionStatus | null>;
  send(agentId: string, text: string, messageId: string, behavior: 'queue' | 'steer'): Promise<{ deliveryStatus?: 'queued'; messageId?: string }>;
  queuedIds(agentId: string): Promise<ReadonlySet<string>>;
  withdraw(agentId: string, messageId: string): Promise<void>;
  hasAlert(key: string): boolean;
  /** 改写需求文件的 `alerts`，不改版本。 */
  writeAlerts(need: string, change: (alerts: AlertRecords) => AlertRecords): Promise<AlertRecords>;
  announce(id: string, spokenName: string): Promise<AnnounceOutcome>;
  log(line: string): void;
}

export interface AlertsSettings extends AlertSwitches, Pick<TaskOverviewThresholds, 'smartZoneTokens' | 'contextWindowFraction'> {
  needYouSpeech: boolean;
  stuckMinutes: number;
  unknownReviewMinutes: number;
}

/** 发送出错时结果是否未知：超时、断线等，消息可能已经送到。未知时不自动重发（插件约束“结果未知时不自动重发”）。 */
export function isUnknownOutcome(error: unknown): boolean {
  if (error && typeof error === 'object' && error.constructor?.name === 'DeadlineError') return true;
  const text = error instanceof Error ? error.message : String(error ?? '');
  return /(timeout|timed out|超时|disconnected|connection|socket|transport|closed|断开|未收到)/i.test(text);
}

/**
 * 告警运行时：登记模块每推导出一次视图就调 `handle`。同一需求串行处理。
 * - 发送成功后先更新内存中的记录，再写盘；写盘失败也不会在本进程内重发。
 * - 发送结果未知（超时、断线）记为已尝试（`outcome: 'unknown'`），不再自动重发。
 * - 发送明确失败（例如主会话不存在）不记录，下次推导再试。
 * - 需求消失、损坏或视图不是 ok 时，清掉这个需求在人工待办里的「需要你」。
 * 停止后不再处理，并等已开始的处理结束。
 */
export class AlertsRuntime implements TaskOverviewAlertsService {
  private readonly port: AlertsPort;
  private readonly settings: AlertsSettings;
  private readonly chains = new Map<string, Promise<void>>();
  private readonly entries = new Map<string, NeedYouEntry[]>();
  /** 需求 → 本模块已知的最新告警记录。排队的视图可能早于上一次写入，以这里为准。 */
  private readonly known = new Map<string, AlertRecords>();
  private readonly claimedThresholds = new Set<string>();
  private stopped = false;

  constructor(port: AlertsPort, settings: AlertsSettings) {
    this.port = port;
    this.settings = settings;
  }

  needYou(): NeedYouEntry[] {
    return [...this.entries.values()].flat().sort((a, b) => a.at.localeCompare(b.at) || a.key.localeCompare(b.key));
  }

  handle(event: { need: string; file: TaskOverviewNeedFile | null; view: TaskOverviewView }): Promise<void> {
    return this.serial(event.need, () => this.process(event));
  }

  private serial(need: string, run: () => Promise<void>): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const previous = this.chains.get(need) ?? Promise.resolve();
    const next = previous.then(async () => { if (!this.stopped) await run(); }).catch(error => {
      if (!this.stopped) this.port.log(`任务概览告警处理失败（需求 ${need}）：${summarizeError(error)}`);
    });
    this.chains.set(need, next);
    void next.finally(() => { if (this.chains.get(need) === next) this.chains.delete(need); });
    return next;
  }

  /** 只撤回本模块发送且仍在 Paseo 队列中的消息。归档后即使工单已解除关联，也用记录中的主机重读。 */
  async reconcileQueued(source?: { id: string; hostId: string }): Promise<void> {
    const matches = (queue: QueuedAlert | undefined) => queue && (!source
      || (queue.sourceAgentId === source.id && queue.sourceHostId === source.hostId));
    await Promise.all([...this.known].flatMap(([need, alerts]) => {
      if (!Object.values(alerts).some(alert => matches(alert.queue))) return [];
      return [this.serial(need, async () => {
        const current = this.known.get(need) ?? {};
        const groups = new Map<string, { queue: QueuedAlert; keys: string[] }>();
        for (const [key, { queue }] of Object.entries(current)) {
          if (!queue || !matches(queue)) continue;
          const group = groups.get(queue.messageId);
          if (group) group.keys.push(key);
          else groups.set(queue.messageId, { queue, keys: [key] });
        }
        const finished = new Set<string>();
        for (const { queue, keys } of groups.values()) {
          if (this.stopped) return;
          try {
            const queued = await this.port.queuedIds(queue.recipientId);
            if (queued.has(queue.messageId)) {
              const session = await this.port.readSession(queue.sourceAgentId, queue.sourceHostId);
              if (!session || !isInactive(session) || this.stopped) continue;
              await this.port.withdraw(queue.recipientId, queue.messageId);
            } else if (keys.some(key => current[key]?.outcome === 'unknown' &&
              this.port.now() - Date.parse(current[key]!.notifiedAt) < UNKNOWN_QUEUE_WAIT_MS)) {
              continue;
            }
            keys.forEach(key => finished.add(key));
          } catch (error) {
            this.port.log(`任务概览告警队列检查失败（需求 ${need}）：${summarizeError(error)}`);
          }
        }
        if (!finished.size || this.stopped) return;
        const clear = (records: AlertRecords) => {
          for (const key of finished) {
            const record = records[key];
            if (record?.queue?.messageId !== current[key]?.queue?.messageId || !record) continue;
            const { queue: _queue, ...rest } = record;
            records[key] = rest;
          }
          return records;
        };
        this.known.set(need, await this.port.writeAlerts(need, clear));
      })];
    }));
  }

  private async deliverContext(file: TaskOverviewNeedFile, view: TaskOverviewView, conditions: AlertCondition[], at: string, added: AlertRecords): Promise<void> {
    const fresh = conditions.filter(({ key }) => !key.startsWith('context:') ||
      (!this.claimedThresholds.has(key) && !this.port.hasAlert(key)
        && ![...this.known.values()].some(records => records[key])));
    if (!fresh.length) return;
    const keys = fresh.filter(({ key }) => key.startsWith('context:')).map(({ key }) => key);
    for (const key of keys) this.claimedThresholds.add(key);
    try {
      await this.deliver(file, view, fresh, at, added);
      // 先记下已发送的门槛，再释放占用。另一份需求的推导可能已在等待状态读取。
      const records = { ...this.known.get(file.need) };
      for (const key of keys) if (added[key]) records[key] = added[key];
      this.known.set(file.need, records);
    } finally {
      for (const key of keys) this.claimedThresholds.delete(key);
    }
  }

  private async deliver(file: TaskOverviewNeedFile, view: TaskOverviewView, conditions: AlertCondition[], at: string, added: AlertRecords): Promise<void> {
    if (this.stopped) return;
    const condition = conditions[0]!;
    if (condition.context) {
      const source = await this.port.readSession(condition.agentId, condition.hostId).catch(() => null);
      if (!source || isInactive(source) || this.stopped) return;
    }
    const messageId = randomUUID();
    let outcome: 'sent' | 'unknown' = 'sent';
    let queuedId: string | undefined;
    try {
      const receipt = await this.port.send(file.mainAgentId, alertMessage(view, conditions), messageId, condition.context ? 'queue' : 'steer');
      if (receipt.deliveryStatus === 'queued') queuedId = receipt.messageId ?? messageId;
    } catch (error) {
      if (!isUnknownOutcome(error)) {
        this.port.log(`任务概览告警发送失败（需求 ${file.need}），下次推导再试：${summarizeError(error)}`);
        return;
      }
      outcome = 'unknown';
      queuedId = messageId;
      this.port.log(`任务概览告警发送结果未知（需求 ${file.need}），记为已尝试，不自动重发：${summarizeError(error)}`);
    }
    for (const item of conditions) {
      added[item.key] = {
        firstAt: at, notifiedAt: at, ...(outcome === 'unknown' ? { outcome } : {}),
        ...(condition.context && queuedId ? {
          queue: { sourceHostId: condition.hostId, sourceAgentId: condition.agentId, recipientId: file.mainAgentId, messageId: queuedId },
        } : {}),
      };
    }
  }

  private async process({ need, file, view }: { need: string; file: TaskOverviewNeedFile | null; view: TaskOverviewView }): Promise<void> {
    if (this.stopped) return;
    if (!file || view.status !== 'ok') {
      this.entries.delete(need);
      if (!file) this.known.delete(need);
      return;
    }
    const nowMs = this.port.now();
    const at = new Date(nowMs).toISOString();

    // 「需要你」进出人工待办。
    const needYou = needYouEntries(file, view);
    this.entries.set(need, needYou);
    const needYouKeys = new Set(needYou.map(entry => entry.key));
    const alerts = this.known.get(need) ?? file.alerts;
    this.known.set(need, alerts);

    // 告警条件。
    const conditions = currentConditions(view, this.settings, this.settings, nowMs);
    const active = new Set(conditions.map(condition => condition.key));
    const fresh = conditions.filter(condition => !alerts[condition.key]);
    const removed = recoveredKeys(view, alerts, needYouKeys, active);

    const added: AlertRecords = {};
    if (fresh.length) {
      const main = await this.port.readSession(file.mainAgentId, file.hostId).catch(() => null);
      if (!main || isInactive(main)) {
        this.port.log(`任务概览告警未发送（需求 ${need}）：主会话 ${file.mainAgentId} ${main ? '已归档或关闭' : '读不到'}`);
      } else {
        const contextByAgent = new Map<string, AlertCondition[]>();
        const other: AlertCondition[] = [];
        for (const item of fresh) {
          if (item.context) {
            const group = contextByAgent.get(item.agentId) ?? [];
            group.push(item);
            contextByAgent.set(item.agentId, group);
          } else {
            other.push(item);
          }
        }
        for (const group of contextByAgent.values()) await this.deliverContext(file, view, group, at, added);
        if (other.length) await this.deliver(file, view, other, at, added);
      }
    }

    // 语音播报：每次最多播一条，问答模块有自己的冷却。回执未知时记为已尝试，不再自动重播。
    if (this.settings.needYouSpeech && !this.stopped) {
      const pending = needYou.find(entry => !alerts[`need-you:${entry.key}`]);
      if (pending) {
        const outcome = await this.port.announce(`task-overview:${need}:${pending.key}`, file.title).catch((): AnnounceOutcome => 'unknown');
        if (outcome !== 'skipped') added[`need-you:${pending.key}`] = { firstAt: pending.at, notifiedAt: at, ...(outcome === 'unknown' ? { outcome } : {}) };
      }
    }

    if (!Object.keys(added).length && !removed.length) return;
    const apply = (current: AlertRecords) => {
      const next = { ...current, ...added };
      for (const key of removed) delete next[key];
      return next;
    };
    // 先更新内存，再写盘：写盘失败或进程内排队的旧视图都不会导致重发。
    this.known.set(need, apply(alerts));
    const saved = await this.port.writeAlerts(need, apply);
    this.known.set(need, saved);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled([...this.chains.values()]);
    this.entries.clear();
  }
}
