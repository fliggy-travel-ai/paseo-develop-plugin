import { measureTask } from '../../core/call-timing.ts';
import { statfs } from 'node:fs/promises';
import { freemem } from 'node:os';
import { isMainInstance, type Module } from '../types.ts';
import { HOST_DISK_FALLBACK, HostDiskSectionSchema, type HostDiskSection } from './config.ts';
import { HostDiskMonitor, type AgentSummary } from './runtime.ts';

/** 主机磁盘告警：本机剩余磁盘或内存不足时交给总协调会话，没有就另建清理会话。 */
export const hostDiskModule: Module<HostDiskSection> = {
  id: 'ops.hostDisk',
  label: '主机磁盘告警',
  defaultEnabled: true,
  appliesTo: isMainInstance,
  config: { section: 'hostDisk', spec: { schema: HostDiskSectionSchema, fallback: HOST_DISK_FALLBACK } },
  register(context) {
    const { config, services } = context;
    const monitor = new HostDiskMonitor(config, context.machine.machine ?? 'local', {
      read: async () => ({
        disks: await Promise.all(config.paths.map(async path => { const stats = await statfs(path); return { path, freeBytes: Number(stats.bavail) * Number(stats.bsize) }; })),
        freeMemoryBytes: freemem(),
      }),
      agents: async () => {
        const { client } = await services.daemon.ready();
        const agents: AgentSummary[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 100; page++) {
          const result = await client.fetchAgents({ includeBackground: true, filter: { includeArchived: false }, page: { limit: 100, ...(cursor ? { cursor } : {}) } });
          for (const { agent } of result.entries) agents.push({ id: agent.id, title: agent.title ?? null, status: agent.status, archivedAt: agent.archivedAt ?? null, labels: agent.labels });
          if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor || result.pageInfo.nextCursor === cursor) return agents;
          cursor = result.pageInfo.nextCursor;
        }
        throw new Error('会话清单未完整返回');
      },
      send: async (agentId, text) => { const { client } = await services.daemon.ready(); await client.sendAgentMessage(agentId, text, { activeTurnBehavior: 'steer' }); },
      create: async options => {
        const cleanup = config.cleanup;
        if (!cleanup) throw new Error('没有配置 hostDisk.cleanup');
        const { client } = await services.daemon.ready();
        const created = await client.createAgent({ provider: cleanup.provider, model: cleanup.model, cwd: cleanup.cwd, ...(cleanup.modeId ? { modeId: cleanup.modeId } : {}), ...(cleanup.workspaceId ? { workspaceId: cleanup.workspaceId } : {}), ...options });
        return created.id;
      },
      log: line => { console.error(`[开发自动化·主机磁盘告警] ${line}`); },
    });
    let running = false;
    const tick = () => {
      if (running) return;
      running = true;
      measureTask('check-host-resources', () => monitor.check()).catch(error => { context.fail(error); }).finally(() => { running = false; });
    };
    const timer = setInterval(tick, config.intervalMinutes * 60_000);
    timer.unref?.();
    tick();
    return () => { clearInterval(timer); };
  },
};
