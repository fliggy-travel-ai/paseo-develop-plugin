import { summarizeError } from '../../core/modules.ts';
import { deadline } from '../../core/hosts.ts';
import { isMainInstance, mainOf, type Module } from '../types.ts';
import type { TaskOverviewSection } from '../task-overview-registry/config.ts';
import { AlertsRuntime } from './runtime.ts';

const SEND_TIMEOUT_MS = 15_000;

/**
 * 任务概览告警与人工待办（fliggy-travel-ai/deepseek-harness#2643 工单 5）。
 * - 子会话上下文达到阈值、上下文未知且运行过久、卡住时，给主会话发一次消息；条件恢复后清除记录。
 * - 主会话登记的「需要你」进入人工待办，用问答模块的语音提醒播报一次；卡点解除后从待办移除。只提醒，不替用户处理。
 * 依赖 `taskOverview.registry`：用它推导出的视图判定，告警记录写进它的需求文件 `alerts`。配置读 machine.json 的 `taskOverview` 区块。
 */
export const taskOverviewAlertsModule: Module = {
  id: 'taskOverview.alerts',
  label: '任务概览告警与人工待办',
  defaultEnabled: true,
  appliesTo: isMainInstance,
  register(context) {
    const { services, machine } = context;
    const main = mainOf(context);
    const registry = main.taskOverviewRegistry;
    if (!registry) throw new Error('任务概览需求登记模块 taskOverview.registry 没有运行，告警模块不能启动');
    const section = machine.section<TaskOverviewSection>('taskOverview');
    if (!section.ok) throw new Error(`machine.json 的 taskOverview 区块无效：${section.error}`);
    const config = section.value;
    const log = (line: string) => console.error(`[开发自动化·任务概览告警] ${line}`);

    const runtime = new AlertsRuntime({
      now: Date.now,
      readSession: async agentId => (await (await services.daemon.ready()).client.fetchAgent(agentId))?.agent ?? null,
      // 发送设超时；超时按“结果未知”处理，不自动重发。
      send: async (agentId, text) => {
        const { client } = await services.daemon.ready();
        await deadline(client.sendAgentMessage(agentId, text, { activeTurnBehavior: 'steer' }), SEND_TIMEOUT_MS);
      },
      writeAlerts: (need, change) => registry.writeAlerts(need, change),
      announce: async (id, spokenName) => {
        if (!main.isModuleRunning('answer.presence', machine)) return 'skipped';
        try {
          const result = await (await main.readyPresence()).announce(id, spokenName);
          return result.played ? 'played' : result.unknown ? 'unknown' : 'skipped';
        } catch (error) { log(`语音播报失败：${summarizeError(error)}`); return 'skipped'; }
      },
      log,
    }, {
      alertContext: config.alertContext,
      alertStuck: config.alertStuck,
      needYouSpeech: config.needYouSpeech,
      stuckMinutes: config.stuckMinutes,
      unknownReviewMinutes: config.unknownReviewMinutes,
    });

    main.taskOverviewAlerts = runtime;
    const removeListener = registry.onView(event => { void runtime.handle(event); });

    return async () => {
      removeListener();
      if (main.taskOverviewAlerts === runtime) main.taskOverviewAlerts = null;
      await runtime.stop();
    };
  },
};
