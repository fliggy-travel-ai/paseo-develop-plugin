import {
  TASK_OVERVIEW_DEFAULTS,
  TaskOverviewNeedFileSchema,
  TaskOverviewSessionFactsSchema,
  type HostState,
  type SessionTodoItem,
  type TaskOverviewEvent,
  type TaskOverviewSessionFacts,
  type TaskOverviewView,
  type TicketRecord,
} from '../../shared/task-overview.ts';
import { buildTaskOverviewView, emptyTaskOverviewView } from '../../shared/task-overview-derive.ts';

/**
 * 任务概览界面夹具：内容对齐 UI 稿 `mockups/task-overview-sidebar-v2.html`，经推导核心生成视图。
 * 数据全部虚构。
 */

export const SCENE_NOW = Date.parse('2026-12-01T06:40:00.000Z');
const iso = (minutesAgo: number) => new Date(SCENE_NOW - minutesAgo * 60_000).toISOString();
const SPEC = 'https://github.com/example-org/harness/issues/2643'; // scan-allow
const LEDGER = 'https://github.com/example-org/harness/issues/2643#ledger'; // scan-allow
const PR = 'https://github.com/example-org/hotel/pull/41'; // scan-allow

const MINI = 'srv_mini';
const BOOK = 'srv_book';

function ticket(key: string, title: string, extra: Partial<TicketRecord> = {}): TicketRecord {
  return { key, title, dependsOn: [], sessions: [], unlinked: [], order: 0, registered: null, acceptance: [], handoffs: [], ...extra };
}

function todo(items: Array<[string, 'd' | 'p' | 'o']>, hasProgressState = true) {
  const list: SessionTodoItem[] = items.map(([text, state]) => ({
    text,
    status: state === 'd' ? 'completed' : state === 'p' ? 'in_progress' : 'pending',
    ...(state === 'p' ? { activeForm: `正在${text}` } : {}),
  }));
  return { items: list, at: iso(2), hasProgressState };
}

function fact(agentId: string, title: string, extra: Partial<TaskOverviewSessionFacts> = {}): TaskOverviewSessionFacts {
  return TaskOverviewSessionFactsSchema.parse({
    agentId,
    hostId: MINI,
    title,
    provider: 'claude',
    model: 'Opus 5.5',
    labels: { need: '2643', role: 'module' },
    workspaceId: `ws_${agentId}`,
    status: 'idle',
    working: false,
    archivedAt: null,
    createdAt: iso(180),
    lastActivityAt: iso(3),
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

const run = { status: 'running', working: true } as const;

const TICKETS: TicketRecord[] = [
  ticket('research', '比价数据源调研', { summary: '梳理各渠道价格接口与更新频率。', registered: { state: 'done', waitingOn: [], at: iso(400), by: 'agent_main' } }),
  ticket('contract', '接口契约设计', { dependsOn: ['research'], registered: { state: 'done', waitingOn: [], at: iso(300), by: 'agent_main' } }),
  ticket('backend', '后端比价服务', {
    summary: '按契约实现比价查询接口，并接入按商家与日期分片的价格缓存。',
    repo: 'example-org/hotel',
    prUrl: PR,
    dependsOn: ['contract'],
    sessions: ['be_old', 'be'],
    handoffs: [{ from: 'be_old', to: 'be', kind: 'replace', note: '前任上下文超过 smart zone，在阶段边界交接', at: iso(80) }],
  }),
  ticket('frontend', '前端比价页面', {
    dependsOn: ['contract'],
    sessions: ['fe', 'fe_review'],
    acceptance: [
      { round: 1, result: 'returned', reason: '空数据状态没有提示文案', evidence: [], at: iso(170) },
      { round: 2, result: 'recording', evidence: ['https://example.com/rec/2'], at: iso(20) }, // scan-allow
    ],
  }),
  ticket('migrate', '数据迁移脚本', {
    dependsOn: ['contract'],
    sessions: ['mig'],
    registered: { state: 'blocked', blockedNeeds: '批准历史价格迁移会话对预发库执行写入', waitingOn: [], at: iso(6), by: 'agent_main' },
  }),
  ticket('joint', '前后端联调', { dependsOn: ['backend', 'frontend'] }),
  ticket('env', '预发验收环境', { dependsOn: ['migrate'], sessions: ['env'] }),
  ticket('mini', '真机验收 Mac mini', {
    dependsOn: ['joint'],
    sessions: ['acc_mini'],
    registered: { state: 'waiting', waitingKind: 'dependency', waitingFor: '验收环境由运维任务提供', waitingOn: ['env'], at: iso(12), by: 'agent_main' },
  }),
  ticket('book', '真机验收 MacBook', {
    dependsOn: ['joint'],
    sessions: ['acc_book'],
    registered: { state: 'waiting', waitingKind: 'dependency', waitingFor: '验收环境由运维任务提供', waitingOn: ['env'], at: iso(12), by: 'agent_main' },
  }),
  ticket('review', '代码审查', { dependsOn: ['mini', 'book'] }),
  ticket('deploy', '合并部署', { dependsOn: ['review'] }),
  ticket('perf', '比价接口性能压测', { sessions: ['perf'] }),
  ticket('copy', '商家后台文案校对', {
    sessions: ['copy'],
    registered: { state: 'waiting', waitingKind: 'user', waitingFor: '确认差价提示用“比全网低”还是“比均价低”', waitingOn: [], at: iso(9), by: 'agent_main' },
  }),
  ticket('monitor', '监控告警配置', {
    sessions: ['mon'],
    registered: { state: 'waiting', waitingKind: 'root', waitingFor: '子会话已结束本轮', waitingOn: [], at: iso(15), by: 'agent_main' },
  }),
];

const FACTS: TaskOverviewSessionFacts[] = [
  fact('be_old', '后端比价服务实现（前任）', {
    provider: 'gemini', model: 'Hydrogen', status: 'closed', lastActivityAt: iso(62),
    lastReply: { text: '已写交接说明：缓存分片完成，单测剩两个用例。', at: iso(62) },
    todo: todo([['定位比价查询入口', 'd'], ['按契约实现比价查询接口', 'd']]),
  }),
  fact('be', '后端比价服务实现', {
    ...run, provider: 'gemini', model: 'Hydrogen', lastActivityAt: iso(3), activeTurnStartedAt: iso(20),
    todo: todo([['定位比价查询入口', 'd'], ['按契约实现比价查询接口', 'd'], ['接入按商家与日期分片的价格缓存', 'd'], ['补充缓存失效测试', 'p'], ['处理渠道超时降级', 'o'], ['补接口文档', 'o'], ['自测并提交', 'o']]),
    context: { source: 'provider', usedTokens: 412_000, maxTokens: 1_000_000 },
  }),
  fact('fe', '前端比价页面实现', {
    hostId: BOOK, provider: 'codex', model: 'gpt-6.2-sol',
    todo: todo([['页面骨架', 'd'], ['价格对比表', 'd'], ['差价提示', 'd'], ['空数据状态文案', 'd'], ['自测', 'o']]),
    lastReply: { text: '实现已推送，等评审。', at: iso(30) },
    context: { source: 'estimate-input', usedTokens: 238_000 },
  }),
  fact('fe_review', '前端比价页面评审', {
    ...run, hostId: BOOK, labels: { need: '2643', role: 'review' },
    todo: todo([['读改动', 'd'], ['核对空状态', 'p'], ['写评审意见', 'o']]),
    context: { source: 'provider', usedTokens: 96_000, maxTokens: 200_000 },
  }),
  fact('mig', '历史价格迁移', {
    ...run, pendingPermissions: [{ id: 'perm-1', title: '对预发库执行写入' }],
    todo: todo([['生成迁移脚本', 'd'], ['测试库演练', 'd'], ['预发库写入', 'p'], ['核对行数', 'o']]),
    context: { source: 'provider', usedTokens: 610_000, maxTokens: 1_000_000 },
  }),
  fact('env', '预发验收环境搭建', {
    ...run, labels: { need: '2643', role: 'quality' }, provider: 'acp', model: 'Kimi K3.1 Pro',
    context: { source: 'unknown', unknownReason: 'not-reported' },
    todo: todo([['申请预发实例', 'd'], ['导入演示数据', 'd'], ['配置域名', 'd'], ['冒烟检查', 'o'], ['交付验收账号', 'o']], false),
  }),
  fact('acc_mini', '真机验收（Mac mini）', { labels: { need: '2643', role: 'quality' }, todo: todo([['准备录屏脚本', 'd'], ['等验收环境', 'o'], ['录屏', 'o']]) }),
  fact('acc_book', '真机验收（MacBook）', { hostId: BOOK, labels: { need: '2643', role: 'quality' }, todo: todo([['准备录屏脚本', 'd'], ['等验收环境', 'o'], ['录屏', 'o'], ['回传证据', 'o'], ['写验收说明', 'o'], ['清点问题', 'o']]) }),
  fact('perf', '比价接口压测', {
    ...run, provider: 'grok', model: 'grok-4.7',
    failureStreak: { toolName: 'Bash', errorHash: 'h1', count: 3, lastAt: iso(4) },
    todo: todo([['写压测数据生成脚本', 'p'], ['跑基线', 'o'], ['出报告', 'o']]),
  }),
  fact('copy', '商家后台文案校对', {
    pendingQuestions: [{ id: 'q-1', title: '差价提示用哪个说法' }],
    failureStreak: { toolName: 'Read', errorHash: 'h2', count: 3, lastAt: iso(5) },
    todo: todo([['收集文案', 'd'], ['对齐术语', 'd'], ['差价提示', 'p'], ['定稿', 'o']]),
  }),
  fact('mon', '监控告警配置', {
    provider: 'deepseek', model: 'Flash 4.1',
    todo: todo([['指标清单', 'd'], ['告警规则', 'd'], ['值班路由', 'd'], ['演练', 'd'], ['文档', 'd']]),
  }),
  fact('stray', '价格缓存预热脚本', {
    ...run, provider: 'codex', model: 'gpt-6.2-sol', lastActivityAt: iso(1), activeTurnStartedAt: iso(50),
    context: { source: 'unknown', unknownReason: 'no-data' },
    lastReply: { text: '在写缓存预热脚本，还没有对应任务。', at: iso(1) },
  }),
];

const EVENTS: Array<[number, TaskOverviewEvent['tone'], string]> = [
  [6, 'bad', '数据迁移脚本被阻塞：需要你批准历史价格迁移会话对预发库执行写入'],
  [12, 'bad', '比价接口性能压测：疑似兜圈子，压测数据生成脚本连续 3 次超时'],
  [20, 'info', '后端比价服务：新实现会话接替前任，前任上下文超过 smart zone'],
  [35, 'info', '前端比价页面变为评审中：评审会话开始'],
  [170, 'bad', '前端比价页面：验收录屏第 1 轮退回，空数据状态没有提示文案'],
  [300, 'good', '接口契约设计完成'],
];

export const SCENE_HOSTS: HostState[] = [
  { hostId: MINI, name: 'Mac mini', state: 'ok', error: null, collectedAt: iso(0) },
  { hostId: BOOK, name: 'MacBook', state: 'ok', error: null, collectedAt: iso(0) },
];

export function sceneView(): TaskOverviewView {
  const file = TaskOverviewNeedFileSchema.parse({
    version: 1,
    need: '2643',
    revision: 12,
    createdAt: iso(600),
    updatedAt: iso(1),
    title: '酒店比价改造',
    summary: '商家后台展示各渠道价格和差价提示',
    specUrl: SPEC,
    ledgerUrl: LEDGER,
    hostId: MINI,
    workspaceId: 'ws_main',
    mainAgentId: 'agent_main',
    lastStage: '开发中',
    rework: [{ from: '验证中', to: '开发中', note: '验收退回', at: iso(170), by: 'agent_main' }],
    repoStages: { 'example-org/hotel': { build: { status: 'active', at: iso(30) }, test: { status: 'pending', at: iso(30) } } },
    tickets: Object.fromEntries(TICKETS.map((item, index) => [item.key, { ...item, order: index }])),
    events: EVENTS.map(([minutes, tone, text], index) => ({ id: `e${index}`, at: iso(minutes), kind: 'ticket.state', tone, text })),
  });
  const view = buildTaskOverviewView({
    file,
    workspaceTitle: '2643【开发中】酒店比价改造',
    facts: FACTS,
    hosts: SCENE_HOSTS,
    thresholds: TASK_OVERVIEW_DEFAULTS,
    nowMs: SCENE_NOW,
  });
  // 采集时间写成 12 秒前，接近 UI 稿。
  return { ...view, collectedAt: new Date(SCENE_NOW - 12_000).toISOString() };
}

export function noMainView(): TaskOverviewView {
  return emptyTaskOverviewView({ workspaceId: 'ws_other', status: 'no-main', message: '这个工作区没有主会话', nowMs: SCENE_NOW });
}
