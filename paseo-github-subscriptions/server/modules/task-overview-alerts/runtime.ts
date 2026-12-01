import type { TaskOverviewNeedFile, TaskOverviewView } from '../../../shared/task-overview.ts';
import { summarizeError } from '../../core/modules.ts';
import { alertMessage, currentConditions, needYouEntries, recoveredKeys, type AlertSwitches, type NeedYouEntry } from './rules.ts';

/** 待办汇总读「需要你」用的服务（挂在 `MainServices.taskOverviewAlerts`）。 */
export interface TaskOverviewAlertsService {
  /** 本机全部需求中，主会话登记、仍未解除的「需要你」。 */
  needYou(): NeedYouEntry[];
}

export interface AlertsPort {
  now(): number;
  /** 读主会话；已归档或读不到时不发告警。 */
  readSession(agentId: string): Promise<{ archivedAt?: string | null } | null>;
  send(agentId: string, text: string): Promise<void>;
  /** 改写需求文件的 `alerts`，不改版本。 */
  writeAlerts(need: string, change: (alerts: TaskOverviewNeedFile['alerts']) => TaskOverviewNeedFile['alerts']): Promise<TaskOverviewNeedFile['alerts']>;
  /** 语音播报一条「需要你」；问答模块没运行、不在线、冷却中时返回 false，下次再试。 */
  announce(id: string, spokenName: string): Promise<boolean>;
  log(line: string): void;
}

export interface AlertsSettings extends AlertSwitches {
  needYouSpeech: boolean;
  stuckMinutes: number;
  unknownReviewMinutes: number;
}

/**
 * 告警运行时：登记模块每推导出一次视图就调 `handle`。同一需求串行处理。
 * 只在发送成功后记下告警；发送失败时下次推导再试。停止后不再处理，并等已开始的处理结束。
 */
export class AlertsRuntime implements TaskOverviewAlertsService {
  private readonly port: AlertsPort;
  private readonly settings: AlertsSettings;
  private readonly chains = new Map<string, Promise<void>>();
  private readonly entries = new Map<string, NeedYouEntry[]>();
  /** 需求 → 本模块最近写入的告警记录。排队的视图可能早于上一次写入，以这里为准。 */
  private readonly written = new Map<string, TaskOverviewNeedFile['alerts']>();
  private stopped = false;

  constructor(port: AlertsPort, settings: AlertsSettings) {
    this.port = port;
    this.settings = settings;
  }

  needYou(): NeedYouEntry[] {
    return [...this.entries.values()].flat().sort((a, b) => a.at.localeCompare(b.at) || a.key.localeCompare(b.key));
  }

  handle(event: { need: string; file: TaskOverviewNeedFile; view: TaskOverviewView }): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const previous = this.chains.get(event.need) ?? Promise.resolve();
    const next = previous.then(() => this.process(event)).catch(error => {
      if (!this.stopped) this.port.log(`任务概览告警处理失败（需求 ${event.need}）：${summarizeError(error)}`);
    });
    this.chains.set(event.need, next);
    void next.finally(() => { if (this.chains.get(event.need) === next) this.chains.delete(event.need); });
    return next;
  }

  private async process({ need, file, view }: { need: string; file: TaskOverviewNeedFile; view: TaskOverviewView }): Promise<void> {
    if (this.stopped || view.status !== 'ok') return;
    const nowMs = this.port.now();
    const at = new Date(nowMs).toISOString();

    // 「需要你」进出人工待办。
    const needYou = needYouEntries(file, view);
    this.entries.set(need, needYou);
    const needYouKeys = new Set(needYou.map(entry => entry.key));
    const alerts = this.written.get(need) ?? file.alerts;

    // 告警条件。
    const conditions = currentConditions(view, this.settings, this.settings, nowMs);
    const active = new Set(conditions.map(condition => condition.key));
    const fresh = conditions.filter(condition => !alerts[condition.key]);
    const removed = recoveredKeys(view, alerts, needYouKeys, active);

    let sent = false;
    if (fresh.length) {
      const main = await this.port.readSession(file.mainAgentId).catch(() => null);
      if (!main || main.archivedAt) {
        this.port.log(`任务概览告警未发送（需求 ${need}）：主会话 ${file.mainAgentId} ${main ? '已归档' : '读不到'}`);
      } else {
        try {
          await this.port.send(file.mainAgentId, alertMessage(view, fresh));
          sent = true;
        } catch (error) {
          this.port.log(`任务概览告警发送失败（需求 ${need}），下次推导再试：${summarizeError(error)}`);
        }
      }
    }

    // 语音播报：每次最多播一条，问答模块有自己的冷却。
    let spoken: NeedYouEntry | null = null;
    if (this.settings.needYouSpeech && !this.stopped) {
      const pending = needYou.find(entry => !alerts[`need-you:${entry.key}`]);
      if (pending) {
        const played = await this.port.announce(`task-overview:${need}:${pending.key}`, file.title).catch(() => false);
        if (played) spoken = pending;
      }
    }

    if (this.stopped || (!sent && !spoken && !removed.length)) return;
    const saved = await this.port.writeAlerts(need, current => {
      const next = { ...current };
      for (const key of removed) delete next[key];
      if (sent) for (const condition of fresh) next[condition.key] = { firstAt: at, notifiedAt: at };
      if (spoken) next[`need-you:${spoken.key}`] = { firstAt: spoken.at, notifiedAt: at };
      return next;
    });
    this.written.set(need, saved);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled([...this.chains.values()]);
    this.entries.clear();
  }
}
