import { summarizeError } from '../../core/modules.ts';
import { deadline } from '../../core/hosts.ts';
import { isMainInstance, mainOf, type Module } from '../types.ts';
import type { TaskOverviewSection } from '../task-overview-registry/config.ts';
import { AlertsRuntime } from './runtime.ts';

const SEND_TIMEOUT_MS = 15_000;
const SESSION_TIMEOUT_MS = 5_000;
const QUEUE_CHECK_INTERVAL_MS = 5_000;

/**
 * 任务概览告警与人工待办（fliggy-travel-ai/deepseek-harness#2643 工单 5）。
 * - 子会话上下文达到阈值、上下文未知且运行过久、卡住时，给主会话发一次消息；上下文门槛跨重复推导去重。
 * - 主会话登记的「需要你」进入人工待办，用问答模块的语音提醒播报一次；卡点解除后从待办移除。只提醒，不替用户处理。
 * 依赖 `taskOverview.registry`：用它推导出的视图判定，告警记录写进它的需求文件 `alerts`。配置读 machine.json 的 `taskOverview` 区块。
 */
export const taskOverviewAlertsModule: Module = {
  id: 'taskOverview.alerts',
  label: '任务概览告警与人工待办',
  defaultEnabled: true,
  backgroundHooks: ['agent.archive.after', 'agent.close.after'],
  appliesTo: isMainInstance,
  register(context) {
    const { services, machine, server } = context;
    const main = mainOf(context);
    const registry = main.taskOverviewRegistry;
    if (!registry) throw new Error('任务概览需求登记模块 taskOverview.registry 没有运行，告警模块不能启动');
    const section = machine.section<TaskOverviewSection>('taskOverview');
    if (!section.ok) throw new Error(`machine.json 的 taskOverview 区块无效：${section.error}`);
    const config = section.value;
    const log = (line: string) => console.error(`[开发自动化·任务概览告警] ${line}`);

    const runtime = new AlertsRuntime({
      now: Date.now,
      readSession: async (agentId, hostId) => {
        const hosts = await main.readyHosts();
        const { client } = await services.daemon.ready();
        const read = async (peer: typeof client) => (await peer.fetchAgent(agentId, { timeout: SESSION_TIMEOUT_MS }))?.agent ?? null;
        return deadline(hostId === hosts.selfId() ? read(client) : hosts.withHost(hostId, read), SESSION_TIMEOUT_MS);
      },
      // 发送设超时；超时按“结果未知”处理，不自动重发。
      send: async (agentId, text, messageId, activeTurnBehavior) => {
        const { client } = await services.daemon.ready();
        return deadline(client.sendAgentMessage(agentId, text, { activeTurnBehavior, messageId }), SEND_TIMEOUT_MS);
      },
      queuedIds: async agentId => {
        const { paseo } = await services.daemon.ready();
        const { items } = await paseo.agents.ref(agentId).queue.list({ timeout: SESSION_TIMEOUT_MS });
        return new Set(items.filter(item => item.state === 'queued').map(item => item.id));
      },
      withdraw: async (agentId, messageId) => {
        const { paseo } = await services.daemon.ready();
        await paseo.agents.ref(agentId).queue.withdraw(messageId, { timeout: SESSION_TIMEOUT_MS });
      },
      hasAlert: key => registry.hasAlert(key),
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
      smartZoneTokens: config.smartZoneTokens,
      contextWindowFraction: config.contextWindowFraction,
      unknownReviewMinutes: config.unknownReviewMinutes,
    });

    main.taskOverviewAlerts = runtime;
    const removeListener = registry.onView(event => { void runtime.handle(event); });

    const checkLocal = async (id: string) => {
      const hostId = (await (await main.readyHosts()).selfHost()).id;
      await runtime.reconcileQueued({ id, hostId });
    };
    const removeArchive = server.addHook('agent.archive.after', async ({ agent }) => checkLocal(agent.id));
    const removeClose = server.addHook('agent.close.after', async ({ agent }) => checkLocal(agent.id));
    let checking = false;
    const timer = setInterval(() => {
      if (checking) return;
      checking = true;
      void runtime.reconcileQueued().finally(() => { checking = false; });
    }, QUEUE_CHECK_INTERVAL_MS);
    timer.unref();

    return async () => {
      clearInterval(timer);
      removeArchive();
      removeClose();
      removeListener();
      if (main.taskOverviewAlerts === runtime) main.taskOverviewAlerts = null;
      await runtime.stop();
    };
  },
};
