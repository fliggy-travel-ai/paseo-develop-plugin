import { join } from 'node:path';
import { z } from 'zod';
import type { TaskOverviewNeedFile } from '../../../shared/task-overview.ts';
import { parentLink, type RoleAgent } from '../../core/session-roles.ts';
import { createSettingsStore } from '../../core/settings-store.ts';
import { deadline } from '../../core/hosts.ts';
import { isChief } from './access.ts';
import type { NeedStore } from './store.ts';
import { mainOf, type Context } from '../types.ts';
import type { TaskOverviewSection } from './config.ts';

export const REGISTRATION_REMINDER_INTERVAL_MS = 60 * 60_000;
const REMINDER = '【任务概览提醒】请给当前会话补齐 role=main 和 need=<需求单号> 标签，并用 task_overview_register 登记或接手任务概览。';
const PAGE_SIZE = 100;
const MAX_PAGES = 100;
type Client = Awaited<ReturnType<Context['services']['daemon']['ready']>>['client'];
type Agent = RoleAgent & { title?: string | null; parentAgentId?: string | null };
type Workspace = { id: string; name: string; archivedAt?: string | null };
type HostAgents = { hostId: string; agents: readonly Agent[] };

function parent(agent: Agent) {
  return parentLink(agent) ?? (agent.parentAgentId ? { agentId: agent.parentAgentId, serverId: undefined } : null);
}

export function reminderCandidates(local: HostAgents, workspaces: readonly Workspace[], remotes: readonly HostAgents[]): Agent[] {
  const named = new Set(workspaces.filter(workspace => !workspace.archivedAt && workspace.name.includes('主会话')).map(workspace => workspace.id));
  const archived = new Set(workspaces.filter(workspace => workspace.archivedAt).map(workspace => workspace.id));
  const localById = new Map(local.agents.map(agent => [agent.id, agent]));
  const parents = new Set<string>();
  for (const { hostId, agents } of [local, ...remotes]) {
    for (const agent of agents) {
      const link = parent(agent);
      if (link && (link.serverId ?? hostId) === local.hostId && (hostId !== local.hostId || link.agentId !== agent.id)) {
        parents.add(link.agentId);
      }
    }
  }
  return local.agents.filter(agent => {
    if (agent.archivedAt || (agent.workspaceId && archived.has(agent.workspaceId))
        || isChief({ title: agent.title ?? null, labels: agent.labels ?? {} })) return false;
    if (parents.has(agent.id)) return true;
    if (!agent.workspaceId || !named.has(agent.workspaceId)) return false;
    const link = parent(agent);
    const localParent = link && (link.serverId ?? local.hostId) === local.hostId ? localById.get(link.agentId) : undefined;
    return agent.labels?.role === 'main' || !localParent || !!localParent.archivedAt || localParent.workspaceId !== agent.workspaceId;
  });
}

type Registration = Pick<TaskOverviewNeedFile, 'mainAgentId' | 'hostId' | 'workspaceId'>;

/** 先落一次发送意图。守护进程回执未知时保留去重键。 */
export async function remindRegistration(agent: Agent, hostId: string, port: {
  seen(agentId: string): boolean;
  read(need: string): Promise<Registration | null>;
  remember(agentId: string): void;
  send(agentId: string, text: string): Promise<void>;
  stopped(): boolean;
}): Promise<void> {
  if (agent.archivedAt || port.seen(agent.id) || port.stopped()) return;
  const need = agent.labels?.need?.trim();
  if (agent.labels?.role === 'main' && need && /^\d{1,9}$/.test(need)) {
    const file = await port.read(need);
    if (file?.mainAgentId === agent.id && file.hostId === hostId && file.workspaceId === agent.workspaceId) return;
  }
  if (port.stopped()) return;
  port.remember(agent.id);
  await port.send(agent.id, REMINDER);
}

async function listAll<Entry>(fetch: (cursor?: string) => Promise<{ entries: Entry[]; pageInfo: { hasMore: boolean; nextCursor?: string | null } }>, stopped: () => boolean) {
  const entries: Entry[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES && !stopped(); page++) {
    const result = await deadline(fetch(cursor), 8_000);
    entries.push(...result.entries);
    if (!result.pageInfo.hasMore) return entries;
    if (!result.pageInfo.nextCursor || result.pageInfo.nextCursor === cursor) break;
    cursor = result.pageInfo.nextCursor;
  }
  throw new Error('任务概览巡检未读完列表');
}

export function registrationReminders(context: Context<TaskOverviewSection>, store: NeedStore, log: (line: string) => void) {
  const ledger = createSettingsStore(
    join(context.stateDirectory, 'task-overview', 'registration-reminders.json'),
    z.strictObject({ reminded: z.array(z.string()).optional() }),
    { reminded: [] as string[] },
  );
  const reminded = new Set(ledger.read().reminded);
  let halted = false;
  const stopped = () => halted;
  const readAgents = (client: Client, includeArchived: boolean) =>
    listAll(cursor => client.fetchAgents({ includeBackground: true, filter: { includeArchived }, page: { limit: PAGE_SIZE, cursor } }), stopped)
      .then(entries => entries.map(({ agent }) => agent));

  const check = async () => {
    const error = ledger.error();
    if (error) throw new Error(`任务概览提醒去重记录不可读：${error}`);
    const { client } = await context.services.daemon.ready();
    if (stopped()) return;
    const selfId = client.getLastServerInfoMessage()?.serverId;
    if (!selfId) throw new Error('读不到本机守护进程标识');
    const hosts = await mainOf(context).readyHosts();
    const [agents, workspaces, hostList] = await Promise.all([
      readAgents(client, true),
      listAll(cursor => client.fetchWorkspaces({ includeBackground: true, page: { limit: PAGE_SIZE, cursor } }), stopped),
      deadline(hosts.hosts(), 8_000).catch(() => {
        if (!stopped()) log('任务概览巡检读不到主机列表，本轮只检查本机派发');
        return [];
      }),
    ]);
    if (stopped()) return;
    const remotes = await Promise.all(hostList.filter(host => host.online && host.id !== selfId).map(async host => {
      try {
        const remoteAgents = await deadline(hosts.withHost(host.id, remote => readAgents(remote, true)), 8_000);
        return { hostId: host.id, agents: remoteAgents };
      } catch {
        if (!stopped()) log('任务概览巡检读不到远端会话，本轮跳过该主机的派发记录');
        return { hostId: host.id, agents: [] };
      }
    }));
    for (const candidate of reminderCandidates({ hostId: selfId, agents }, workspaces, remotes)) {
      if (stopped()) return;
      if (reminded.has(candidate.id)) continue;
      try {
        const current = (await client.fetchAgent(candidate.id, { timeout: 5_000 }))?.agent;
        if (!current || current.workspaceId !== candidate.workspaceId) continue;
        await remindRegistration(current, selfId, {
          seen: id => reminded.has(id),
          read: need => store.read(need),
          remember: id => { ledger.update({ reminded: [...reminded, id] }); reminded.add(id); },
          send: async (id, text) => { await client.sendAgentMessage(id, text, { activeTurnBehavior: 'queue' }); },
          stopped,
        });
      } catch {
        if (!stopped()) log('任务概览提醒核对或投递失败，请核对需求登记和会话回执');
      }
    }
  };
  return { check, stop: () => { halted = true; } };
}
