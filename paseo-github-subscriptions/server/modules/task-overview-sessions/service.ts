import type { SessionFactsOutput } from '../../../shared/task-overview.ts';

/**
 * 本机会话事实服务（模块 taskOverview.sessions 提供，挂在 `MainServices.taskOverviewSessions`）。
 * 模块关闭或出错时该字段为 null；调用方读不到时把本机标为“部分数据”，不要按默认值继续。
 */
export interface TaskOverviewSessionsService {
  /**
   * 本机会话的事实。
   * - `agentIds`：要读的会话编号；本机找不到的放进 `missing`。点名的会话在 15 分钟内保持时间线跟踪。
   * - `need`：再加上本机带这个 `need`（或 `issue`）标签的未归档会话。
   * 结果按会话编号排序。没有缓存的会话会先补读待办，最多等 3 秒。
   */
  facts(query: { agentIds?: readonly string[]; need?: string }): Promise<SessionFactsOutput>;
}
