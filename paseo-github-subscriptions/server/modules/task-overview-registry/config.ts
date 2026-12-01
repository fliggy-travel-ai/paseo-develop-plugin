import { z } from 'zod';
import { TaskOverviewThresholdsSchema, type TaskOverviewThresholds } from '../../../shared/task-overview.ts';

/**
 * machine.json 的 `taskOverview` 区块：需求登记模块 `taskOverview.registry` 和告警模块 `taskOverview.alerts` 共用，
 * 本文件是唯一定义处。会话事实采集模块 `taskOverview.sessions` 用独立的 `taskOverviewSessions` 区块。
 * 推导阈值的字段名和默认值同 `shared/task-overview.ts` 的 `TaskOverviewThresholdsSchema`。
 */
export const TaskOverviewSectionSchema = TaskOverviewThresholdsSchema.extend({
  /** 有界面订阅时重新推导视图的间隔（秒）。 */
  activePollSeconds: z.number().int().min(5).max(300).default(10),
  /** 没有界面订阅时在后台重新推导（写事件）的间隔（秒）。 */
  idlePollSeconds: z.number().int().min(10).max(3600).default(60),
  /** 读取主会话登记的合并请求状态的间隔（分钟）。 */
  prPollMinutes: z.number().int().min(1).max(1440).default(5),
  /** GitHub 剩余请求数低于这个值时跳过合并请求读取，把额度留给事件送达。 */
  prMinRateRemaining: z.number().int().min(0).default(500),
  /** 读另一台主机会话事实的超时（毫秒）。 */
  remoteTimeoutMs: z.number().int().min(1000).max(30_000).default(5000),
  /** 需求收尾（工作区名阶段为「已完成」）超过这么多天，删除需求文件。这是插件自己的数据保留期。 */
  retentionDays: z.number().int().min(1).max(365).default(14),
  /** 告警模块：子会话上下文达到阈值、或上下文未知且运行超过 `unknownReviewMinutes` 时，给主会话发一次消息。 */
  alertContext: z.boolean().default(true),
  /** 告警模块：子会话卡住（运行中超过 `stuckMinutes` 没有活动）时，给主会话发一次消息。 */
  alertStuck: z.boolean().default(true),
  /** 告警模块：主会话登记的「需要你」进入人工待办后，用问答模块的语音提醒播报一次。 */
  needYouSpeech: z.boolean().default(true),
}).strict();
export type TaskOverviewSection = z.infer<typeof TaskOverviewSectionSchema>;
export const TASK_OVERVIEW_SECTION_DEFAULT: TaskOverviewSection = TaskOverviewSectionSchema.parse({});

export function thresholdsOf(section: TaskOverviewSection): TaskOverviewThresholds {
  const { stuckMinutes, smartZoneTokens, contextWindowFraction, unknownReviewMinutes, loopFailedCalls, loopCompactions, loopCompactionWindowMinutes } = section;
  return { stuckMinutes, smartZoneTokens, contextWindowFraction, unknownReviewMinutes, loopFailedCalls, loopCompactions, loopCompactionWindowMinutes };
}
