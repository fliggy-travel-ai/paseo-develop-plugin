import type { TaskOverviewNeedFile, TaskOverviewView } from '../../../shared/task-overview.ts';
import { summarizeError } from '../../core/modules.ts';
import { alertMessage, currentConditions, needYouEntries, recoveredKeys, type AlertSwitches, type NeedYouEntry } from './rules.ts';

/** 待办汇总读「需要你」用的服务（挂在 `MainServices.taskOverviewAlerts`）。 */
export interface TaskOverviewAlertsService {
  /** 本机全部需求中，主会话登记、仍未解除的「需要你」。 */
  needYou(): NeedYouEntry[];
}

type AlertRecords = TaskOverviewNeedFile['alerts'];

/** 语音播报结果：played 已播放；unknown 回执未知（记为已尝试，不再自动重播）；skipped 没播（不在线、冷却中等），之后再试。 */
export type AnnounceOutcome = 'played' | 'unknown' | 'skipped';

export interface AlertsPort {
  now(): number;
  /** 读主会话；已归档或读不到时不发告警。 */
  readSession(agentId: string): Promise<{ archivedAt?: string | null } | null>;
  send(agentId: string, text: string): Promise<void>;
  /** 改写需求文件的 `alerts`，不改版本。 */
  writeAlerts(need: string, change: (alerts: AlertRecords) => AlertRecords): Promise<AlertRecords>;
  announce(id: string, spokenName: string): Promise<AnnounceOutcome>;
  log(line: string): void;
}

export interface AlertsSettings extends AlertSwitches {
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
  private stopped = false;

  constructor(port: AlertsPort, settings: AlertsSettings) {
    this.port = port;
    this.settings = settings;
  }

  needYou(): NeedYouEntry[] {
    return [...this.entries.values()].flat().sort((a, b) => a.at.localeCompare(b.at) || a.key.localeCompare(b.key));
  }

  handle(event: { need: string; file: TaskOverviewNeedFile | null; view: TaskOverviewView }): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const previous = this.chains.get(event.need) ?? Promise.resolve();
    const next = previous.then(() => this.process(event)).catch(error => {
      if (!this.stopped) this.port.log(`任务概览告警处理失败（需求 ${event.need}）：${summarizeError(error)}`);
    });
    this.chains.set(event.need, next);
    void next.finally(() => { if (this.chains.get(event.need) === next) this.chains.delete(event.need); });
    return next;
  }

  private async process({ need, file, view }: { need: string; file: TaskOverviewNeedFile | null; view: TaskOverviewView }): Promise<void> {
    if (this.stopped) return;
    if (!file || view.status !== 'ok') {
      this.entries.delete(need);
      this.known.delete(need);
      return;
    }
    const nowMs = this.port.now();
    const at = new Date(nowMs).toISOString();

    // 「需要你」进出人工待办。
    const needYou = needYouEntries(file, view);
    this.entries.set(need, needYou);
    const needYouKeys = new Set(needYou.map(entry => entry.key));
    const alerts = this.known.get(need) ?? file.alerts;

    // 告警条件。
    const conditions = currentConditions(view, this.settings, this.settings, nowMs);
    const active = new Set(conditions.map(condition => condition.key));
    const fresh = conditions.filter(condition => !alerts[condition.key]);
    const removed = recoveredKeys(view, alerts, needYouKeys, active);

    const added: AlertRecords = {};
    if (fresh.length) {
      const main = await this.port.readSession(file.mainAgentId).catch(() => null);
      if (!main || main.archivedAt) {
        this.port.log(`任务概览告警未发送（需求 ${need}）：主会话 ${file.mainAgentId} ${main ? '已归档' : '读不到'}`);
      } else {
        let outcome: 'sent' | 'unknown' | null = null;
        try {
          await this.port.send(file.mainAgentId, alertMessage(view, fresh));
          outcome = 'sent';
        } catch (error) {
          if (isUnknownOutcome(error)) {
            outcome = 'unknown';
            this.port.log(`任务概览告警发送结果未知（需求 ${need}），记为已尝试，不自动重发：${summarizeError(error)}`);
          } else {
            this.port.log(`任务概览告警发送失败（需求 ${need}），下次推导再试：${summarizeError(error)}`);
          }
        }
        if (outcome) for (const condition of fresh) added[condition.key] = { firstAt: at, notifiedAt: at, ...(outcome === 'unknown' ? { outcome } : {}) };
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
    if (this.stopped) return;
    const saved = await this.port.writeAlerts(need, apply);
    this.known.set(need, saved);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled([...this.chains.values()]);
    this.entries.clear();
  }
}
