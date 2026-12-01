import {
  TASK_OVERVIEW_DEFAULTS,
  TaskOverviewNeedFileSchema,
  TaskOverviewSessionFactsSchema,
  type HostState,
  type TaskOverviewNeedFile,
  type TaskOverviewSessionFacts,
  type TicketRecord,
} from '../shared/task-overview.ts';
import { buildTaskOverviewView } from '../shared/task-overview-derive.ts';

/** 任务概览测试共用的夹具。数据全部虚构。 */

export const NOW = Date.parse('2026-12-01T08:00:00.000Z');
export const iso = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
export const SPEC = 'https://github.com/example-org/harness/issues/2643'; // scan-allow
export const issueUrl = (number: number, repo = 'example-org/harness') => `https://github.com/${repo}/issues/${number}`; // scan-allow

export function ticket(key: string, extra: Partial<TicketRecord> = {}): TicketRecord {
  return { key, title: `任务${key}`, dependsOn: [], sessions: [], unlinked: [], order: 0, registered: null, acceptance: [], handoffs: [], ...extra };
}

export function needFile(tickets: TicketRecord[], extra: Partial<TaskOverviewNeedFile> = {}): TaskOverviewNeedFile {
  return TaskOverviewNeedFileSchema.parse({
    version: 1,
    need: '2643',
    revision: 3,
    createdAt: iso(600),
    updatedAt: iso(1),
    title: '比价页面',
    specUrl: SPEC,
    hostId: 'srv_mini',
    workspaceId: 'ws_main',
    mainAgentId: 'agent_main',
    tickets: Object.fromEntries(tickets.map((item, index) => [item.key, { ...item, order: item.order || index }])),
    ...extra,
  });
}

export function facts(agentId: string, extra: Partial<TaskOverviewSessionFacts> = {}): TaskOverviewSessionFacts {
  return TaskOverviewSessionFactsSchema.parse({
    agentId,
    hostId: 'srv_mini',
    title: `会话${agentId}`,
    provider: 'claude',
    model: 'test-model',
    labels: { need: '2643', role: 'module' },
    workspaceId: 'ws_child',
    status: 'idle',
    working: false,
    archivedAt: null,
    createdAt: iso(120),
    lastActivityAt: iso(1),
    activitySource: 'timeline',
    activeTurnStartedAt: null,
    todo: null,
    lastReply: null,
    failureStreak: null,
    context: { source: 'unknown' },
    collectedAt: iso(0),
    ...extra,
  });
}

export const running = (agentId: string, extra: Partial<TaskOverviewSessionFacts> = {}) =>
  facts(agentId, { status: 'running', working: true, ...extra });

export const OK_HOSTS: HostState[] = [{ hostId: 'srv_mini', name: '主机一', state: 'ok', error: null, collectedAt: iso(0) }];

export function view(file: TaskOverviewNeedFile, sessionFacts: TaskOverviewSessionFacts[], extra: Partial<Parameters<typeof buildTaskOverviewView>[0]> = {}) {
  return buildTaskOverviewView({
    file,
    workspaceTitle: '2643【开发中】比价页面',
    facts: sessionFacts,
    hosts: OK_HOSTS,
    thresholds: TASK_OVERVIEW_DEFAULTS,
    nowMs: NOW,
    ...extra,
  });
}
