import { defineRpc, defineSubscription } from '@getpaseo/plugin';
import { z } from 'zod';

/**
 * 主会话任务概览（fliggy-travel-ai/deepseek-harness#2643）的共用契约。
 *
 * 本文件只放结构和常量，服务端（模块 taskOverview.registry、taskOverview.sessions、taskOverview.alerts）
 * 和客户端（右侧栏面板）都从这里导入。推导用的纯函数在同目录的 task-overview-*.ts。
 *
 * 数据分三层：
 * 1. 需求文件 `TaskOverviewNeedFile`：主会话用会话工具登记的拓扑和状态，存在主会话所在主机，写盘。
 * 2. 会话事实 `TaskOverviewSessionFacts`：插件从 Paseo 采集，只放内存，可以跨主机读取。
 * 3. 视图 `TaskOverviewView`：由前两层推导，界面直接渲染，不再做判断。
 *
 * 命名约定：
 * - 需求键 `need` 是需求单号的字符串，例如 "2643"，取自主会话的 `need` 标签，没有时取 `issue` 标签。
 * - 工单键 `TicketKey` 由主会话自定，建议用工单 Issue 号。
 * - 会话编号 `agentId` 是 Paseo 会话编号；`hostId` 是 Paseo 主机的 serverId。
 * - 时间一律是 ISO 8601 字符串。
 * - RPC 和订阅名只能用小写字母、数字、点、短横线（Paseo 的 `RPC_NAME` 规则），所以前缀是 `task-overview.`。
 */

// ---------------------------------------------------------------------------
// 常量和词表
// ---------------------------------------------------------------------------

/** ODD 的 11 个阶段词，顺序同 DSH `set_stage.py` 的 STAGES。前 10 个是主流程，`暂停` 不在主流程中。 */
export const ODD_STAGES = ['问题核实', '方案待确认', '开发中', '验证中', '生产部署', '最终验收', '复盘待审', '复盘意见实施', '复盘合并中', '已完成', '暂停'] as const;
export const OddStageSchema = z.enum(ODD_STAGES);
export type OddStage = z.infer<typeof OddStageSchema>;
/** 阶段条显示的主流程阶段（不含 `暂停`）。 */
export const ODD_MAIN_STAGES = ODD_STAGES.slice(0, 10) as readonly OddStage[];

/** 工单状态。界面文字见 `TICKET_STATUS_LABELS`。 */
export const TICKET_STATUSES = ['todo', 'doing', 'verifying', 'reviewing', 'waiting', 'blocked', 'done'] as const;
export const TicketStatusSchema = z.enum(TICKET_STATUSES);
export type TicketStatus = z.infer<typeof TicketStatusSchema>;
export const TICKET_STATUS_LABELS: Record<TicketStatus, string> = {
  todo: '未开始', doing: '进行中', verifying: '验证中', reviewing: '评审中', waiting: '等待', blocked: '被阻塞', done: '完成',
};

/** 等待的种类。`user` 计入「在等你」。 */
export const WAITING_KINDS = ['root', 'user', 'merge', 'dependency', 'review', 'handoff'] as const;
export const WaitingKindSchema = z.enum(WAITING_KINDS);
export type WaitingKind = z.infer<typeof WaitingKindSchema>;
export const WAITING_KIND_LABELS: Record<WaitingKind, string> = {
  root: '等主会话', user: '在等你', merge: '等合并', dependency: '等依赖', review: '等评审', handoff: '等接手',
};

/** 会话角色标签 `role` 的已知取值。`main` 是主会话，不作为子会话。其他值和缺省都算实现会话。 */
export const ROLE_LABELS: Record<string, string> = {
  module: '实现', quality: '质量', delivery: '交付', review: '评审', ui: '界面', scheme: '方案', main: '主会话',
};
/** 推导工单状态时的角色分组：评审会话推出“评审中”，质量会话推出“验证中”，其余是实现会话。 */
export type RoleGroup = 'review' | 'quality' | 'impl';

/** 子会话的显示状态。 */
export const SESSION_STATES = ['running', 'idle', 'waiting', 'stuck', 'error', 'closed', 'archived'] as const;
export const SessionStateSchema = z.enum(SESSION_STATES);
export type SessionState = z.infer<typeof SessionStateSchema>;
export const SESSION_STATE_LABELS: Record<SessionState, string> = {
  running: '运行中', idle: '空闲', waiting: '等待', stuck: '卡住', error: '失败', closed: '已关闭', archived: '已归档',
};

/** 会话生命周期：被接替和已归档画成淡色，不参与卡点汇总和工单状态推导。 */
export const SessionLifecycleSchema = z.enum(['active', 'replaced', 'archived']);
export type SessionLifecycle = z.infer<typeof SessionLifecycleSchema>;

/** 按仓库细分阶段的环节（主会话可选登记）。 */
export const RepoPhaseSchema = z.enum(['build', 'test', 'release']);
export type RepoPhase = z.infer<typeof RepoPhaseSchema>;
export const REPO_PHASE_LABELS: Record<RepoPhase, string> = { build: '实现', test: '测试', release: '发布' };
export const PhaseStatusSchema = z.enum(['pending', 'active', 'done', 'blocked', 'skipped']);
export type PhaseStatus = z.infer<typeof PhaseStatusSchema>;

export const HandoffKindSchema = z.enum(['handoff', 'review', 'return', 'replace']);
export type HandoffKind = z.infer<typeof HandoffKindSchema>;
export const HANDOFF_KIND_LABELS: Record<HandoffKind, string> = { handoff: '交接', review: '送评审', return: '退回', replace: '接替' };

export const AcceptanceResultSchema = z.enum(['recording', 'pending_review', 'returned', 'passed', 'interrupted']);
export type AcceptanceResult = z.infer<typeof AcceptanceResultSchema>;
export const ACCEPTANCE_RESULT_LABELS: Record<AcceptanceResult, string> = {
  recording: '录制中', pending_review: '待审', returned: '退回', passed: '通过', interrupted: '中断',
};

/** 上下文数字的来源：`provider` 为 Provider 报告的窗口占用；`estimate-input` 用输入 token 估算；`unknown` 没有数字。 */
export const ContextSourceSchema = z.enum(['provider', 'estimate-input', 'unknown']);
export type ContextSource = z.infer<typeof ContextSourceSchema>;

/** 推导用的阈值。工单 5 的 `machine.json` 区块 `taskOverview` 使用同名字段，默认值见 `TASK_OVERVIEW_DEFAULTS`。 */
export const TaskOverviewThresholdsSchema = z.object({
  /** 运行中会话多少分钟没有活动算“卡住”。 */
  stuckMinutes: z.number().positive().default(15),
  /** smart zone 的 token 数。 */
  smartZoneTokens: z.number().int().positive().default(500_000),
  /** 已知窗口上限时，占用达到上限的这个比例也算接近 smart zone。 */
  contextWindowFraction: z.number().gt(0).lte(1).default(0.8),
  /** 上下文未知的会话运行超过这么多分钟，提示主会话人工检查一次。 */
  unknownReviewMinutes: z.number().positive().default(45),
  /** 同名工具调用连续失败且错误相同达到这个次数，标“疑似兜圈子”。 */
  loopFailedCalls: z.number().int().min(2).default(3),
  /** 在 `loopCompactionWindowMinutes` 分钟内压缩上下文达到这个次数，标“疑似兜圈子”。 */
  loopCompactions: z.number().int().min(2).default(2),
  loopCompactionWindowMinutes: z.number().positive().default(30),
});
export type TaskOverviewThresholds = z.infer<typeof TaskOverviewThresholdsSchema>;
export const TASK_OVERVIEW_DEFAULTS: TaskOverviewThresholds = TaskOverviewThresholdsSchema.parse({});

/** 需求文件、事件和去重记录的上限。 */
export const TASK_OVERVIEW_LIMITS = {
  tickets: 60,
  dependsOn: 20,
  events: 500,
  recentOps: 200,
  viewEvents: 30,
  lastReplyChars: 200,
} as const;

export const TASK_OVERVIEW_PANEL_ID = 'task-overview';
export const TASK_OVERVIEW_NEED_FILE_VERSION = 1;

// ---------------------------------------------------------------------------
// 会话工具的输入（工单 3 注册的三个工具）
// ---------------------------------------------------------------------------

/** 工单键：主会话自定的稳定键，建议用工单 Issue 号。 */
export const TicketKeySchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,47}$/, '工单键只能用小写字母、数字、点、下划线、短横线，最长 48 个字符');
export type TicketKey = z.infer<typeof TicketKeySchema>;
const AgentIdSchema = z.string().min(1).max(80);
/** 登记的链接只接受 https，界面打开前也再检查一次（`isHttpsUrl`）。 */
const UrlSchema = z.string().url().max(500).refine(value => isHttpsUrl(value), '链接只接受 https:// 开头的地址');

/** 是否为 https 链接。界面只打开这类链接。 */
export function isHttpsUrl(value: string | null | undefined): value is string {
  // 不用 URL 对象：React Native 的 URL 实现不完整。
  return typeof value === 'string' && /^https:\/\/[^\s/?#]+[^\s]*$/i.test(value.trim());
}

export const TASK_OVERVIEW_TOOL_NAMES = {
  register: 'task_overview_register',
  update: 'task_overview_update',
  get: 'task_overview_get',
} as const;

/** 工具 `task_overview_register` 的一个工单。按 `key` 新增或更新，没写的可选字段保持原值。 */
export const RegisterTicketSchema = z.object({
  key: TicketKeySchema,
  /** 给人读的任务名称，不写编号。 */
  title: z.string().min(1).max(40),
  summary: z.string().max(120).optional(),
  repo: z.string().max(60).optional(),
  /** 工单 Issue 链接，用来按会话的 `issue` 标签自动关联会话。 */
  issueUrl: UrlSchema.optional(),
  prUrl: UrlSchema.optional(),
  dependsOn: z.array(TicketKeySchema).max(TASK_OVERVIEW_LIMITS.dependsOn).default([]),
  /** 补充关联的 Paseo 会话编号（标签不够时）。 */
  sessions: z.array(AgentIdSchema).max(20).optional(),
});
export type RegisterTicket = z.infer<typeof RegisterTicketSchema>;

/** 工具 `task_overview_register` 的输入：登记或更新需求拓扑。需求键不在输入中，取自调用方标签。 */
export const RegisterInputSchema = z.object({
  /** 需求名称，界面显示。 */
  title: z.string().min(1).max(30),
  summary: z.string().max(120).optional(),
  /** 需求单链接。 */
  specUrl: UrlSchema.optional(),
  /** 交付记录链接。 */
  ledgerUrl: UrlSchema.optional(),
  tickets: z.array(RegisterTicketSchema).max(TASK_OVERVIEW_LIMITS.tickets),
  /** true 时删除列表外的工单；必须同时带 `baseRevision`。仍有活动会话关联的工单不删除。 */
  removeMissing: z.boolean().default(false),
  baseRevision: z.number().int().nonnegative().optional(),
}).superRefine((value, ctx) => {
  const keys = new Set<string>();
  for (const ticket of value.tickets) {
    if (keys.has(ticket.key)) ctx.addIssue({ code: 'custom', message: `工单键重复：${ticket.key}`, path: ['tickets'] });
    keys.add(ticket.key);
  }
  if (value.removeMissing && value.baseRevision === undefined) {
    ctx.addIssue({ code: 'custom', message: 'removeMissing 为 true 时必须带 baseRevision', path: ['baseRevision'] });
  }
});
export type RegisterInput = z.infer<typeof RegisterInputSchema>;

/** 登记工单状态。`auto` 清除登记，回到插件推导。 */
export const TicketStateOpSchema = z.object({
  op: z.literal('ticket.state'),
  ticket: TicketKeySchema,
  state: z.enum(['blocked', 'waiting', 'done', 'auto']),
  /** `blocked` 必填：需要人做什么。 */
  blockedNeeds: z.string().min(1).max(80).optional(),
  /** `waiting` 必填。 */
  waitingKind: WaitingKindSchema.optional(),
  /** `waiting` 必填：等谁、等什么。 */
  waitingFor: z.string().min(1).max(80).optional(),
  /** 等待的其他工单，画成等待边，不参与分层。 */
  waitingOn: z.array(TicketKeySchema).max(10).optional(),
  /** 覆盖插件生成的证据句。 */
  why: z.string().max(120).optional(),
});
export const TicketLinkOpSchema = z.object({ op: z.literal('ticket.link'), ticket: TicketKeySchema, sessionId: AgentIdSchema });
export const TicketUnlinkOpSchema = z.object({ op: z.literal('ticket.unlink'), ticket: TicketKeySchema, sessionId: AgentIdSchema });
export const TicketPrOpSchema = z.object({ op: z.literal('ticket.pr'), ticket: TicketKeySchema, prUrl: UrlSchema });
export const HandoffOpSchema = z.object({
  op: z.literal('handoff'),
  ticket: TicketKeySchema,
  from: AgentIdSchema,
  to: AgentIdSchema,
  /** `replace` 把 `from` 标为被接替。 */
  kind: HandoffKindSchema,
  note: z.string().max(80).optional(),
});
export const AcceptanceOpSchema = z.object({
  op: z.literal('acceptance'),
  ticket: TicketKeySchema,
  round: z.number().int().positive(),
  result: AcceptanceResultSchema,
  sessionId: AgentIdSchema.optional(),
  reason: z.string().max(120).optional(),
  evidence: z.array(UrlSchema).max(10).default([]),
});
/** 可选的按仓库细分阶段。需求的主阶段从工作区名解析，主会话不登记。 */
export const RepoStageOpSchema = z.object({
  op: z.literal('stage'),
  repo: z.string().min(1).max(60),
  phase: RepoPhaseSchema,
  status: PhaseStatusSchema,
  note: z.string().max(80).optional(),
  url: UrlSchema.optional(),
});
/** 阶段退回，`from`、`to` 是 ODD 阶段词，插件累计次数（记在 `from`）。 */
export const ReworkOpSchema = z.object({ op: z.literal('rework'), from: OddStageSchema, to: OddStageSchema, note: z.string().min(1).max(80) });
/** 主会话确认兜圈子（`looping`）或解除（`none`）。`none` 同时压下登记之前的疑似信号。 */
export const LoopOpSchema = z.object({
  op: z.literal('loop'),
  sessionId: AgentIdSchema,
  level: z.enum(['none', 'looping']),
  problem: z.string().max(80).optional(),
});

export const UpdateChangeSchema = z.discriminatedUnion('op', [
  TicketStateOpSchema, TicketLinkOpSchema, TicketUnlinkOpSchema, TicketPrOpSchema, HandoffOpSchema,
  AcceptanceOpSchema, RepoStageOpSchema, ReworkOpSchema, LoopOpSchema,
]);
export type UpdateChange = z.infer<typeof UpdateChangeSchema>;

/** 工具 `task_overview_update` 的输入：一批状态变化，缺必填字段时整批拒绝。 */
export const UpdateInputSchema = z.object({
  /** 重试时用同一个值，插件在最近 200 条中去重，重复调用直接返回上次结果。 */
  opId: z.string().min(1).max(64).optional(),
  /** 带上而且与当前版本不一致时拒绝。 */
  baseRevision: z.number().int().nonnegative().optional(),
  changes: z.array(UpdateChangeSchema).min(1).max(30),
}).superRefine((value, ctx) => {
  value.changes.forEach((change, index) => {
    if (change.op === 'ticket.state') {
      if (change.state === 'blocked' && !change.blockedNeeds) {
        ctx.addIssue({ code: 'custom', message: `第 ${index + 1} 项：blocked 必须带 blockedNeeds`, path: ['changes', index, 'blockedNeeds'] });
      }
      if (change.state === 'waiting' && (!change.waitingKind || !change.waitingFor)) {
        ctx.addIssue({ code: 'custom', message: `第 ${index + 1} 项：waiting 必须带 waitingKind 和 waitingFor`, path: ['changes', index] });
      }
    }
    if (change.op === 'handoff' && change.from === change.to) {
      ctx.addIssue({ code: 'custom', message: `第 ${index + 1} 项：交接的两个会话相同`, path: ['changes', index] });
    }
  });
});
export type UpdateInput = z.infer<typeof UpdateInputSchema>;

/** 工具 `task_overview_get` 的输入。返回压缩的 Markdown。 */
export const GetInputSchema = z.object({
  /** `sessions`：每个子会话一行；`context`：上下文数字和来源；`events`：事件列表。 */
  include: z.array(z.enum(['sessions', 'events', 'context'])).max(3).default([]),
  /** 只返回这个时间之后的事件。 */
  eventsSince: z.string().datetime().optional(),
});
export type GetInput = z.infer<typeof GetInputSchema>;

// ---------------------------------------------------------------------------
// 需求文件（`$PASEO_HOME/github-subscriptions/task-overview/needs/<need>.json`）
// ---------------------------------------------------------------------------

/** 主会话对工单状态的登记。没有登记时为 null，状态完全由插件推导。 */
export const TicketRegisteredStateSchema = z.object({
  state: z.enum(['blocked', 'waiting', 'done']),
  blockedNeeds: z.string().optional(),
  waitingKind: WaitingKindSchema.optional(),
  waitingFor: z.string().optional(),
  waitingOn: z.array(TicketKeySchema).default([]),
  why: z.string().optional(),
  at: z.string(),
  /** 写入的会话编号。 */
  by: z.string(),
});
export type TicketRegisteredState = z.infer<typeof TicketRegisteredStateSchema>;

export const AcceptanceRoundSchema = z.object({
  round: z.number().int().positive(),
  result: AcceptanceResultSchema,
  sessionId: z.string().optional(),
  reason: z.string().optional(),
  evidence: z.array(z.string()).default([]),
  at: z.string(),
});
export type AcceptanceRound = z.infer<typeof AcceptanceRoundSchema>;

export const HandoffRecordSchema = z.object({
  from: z.string(),
  to: z.string(),
  kind: HandoffKindSchema,
  note: z.string().optional(),
  at: z.string(),
});
export type HandoffRecord = z.infer<typeof HandoffRecordSchema>;

export const TicketRecordSchema = z.object({
  key: TicketKeySchema,
  title: z.string(),
  summary: z.string().optional(),
  repo: z.string().optional(),
  issueUrl: z.string().optional(),
  prUrl: z.string().optional(),
  dependsOn: z.array(TicketKeySchema).default([]),
  /** 主会话显式关联的会话（`register.sessions` 和 `ticket.link`）。 */
  sessions: z.array(z.string()).default([]),
  /** 主会话显式解除的会话；优先于标签自动关联。 */
  unlinked: z.array(z.string()).default([]),
  /** 登记顺序，界面排序用。 */
  order: z.number().int().nonnegative(),
  registered: TicketRegisteredStateSchema.nullable().default(null),
  acceptance: z.array(AcceptanceRoundSchema).default([]),
  handoffs: z.array(HandoffRecordSchema).default([]),
});
export type TicketRecord = z.infer<typeof TicketRecordSchema>;

export const RepoPhaseRecordSchema = z.object({
  status: PhaseStatusSchema,
  note: z.string().optional(),
  url: z.string().optional(),
  at: z.string(),
});
export const ReworkRecordSchema = z.object({ from: OddStageSchema, to: OddStageSchema, note: z.string(), at: z.string(), by: z.string() });
export const LoopMarkSchema = z.object({ level: z.enum(['none', 'looping']), problem: z.string().optional(), at: z.string(), by: z.string() });
export type LoopMark = z.infer<typeof LoopMarkSchema>;

/** 事件的种类。`text` 用任务名称写成，不用编号。 */
export const EVENT_KINDS = [
  'session.started', 'session.ended', 'session.replaced', 'session.archived',
  'ticket.state', 'stage.changed', 'blocked.raised', 'blocked.cleared',
  'loop.changed', 'pr.opened', 'pr.merged', 'rework', 'topology.registered', 'acceptance',
] as const;
export const TaskOverviewEventKindSchema = z.enum(EVENT_KINDS);
export type TaskOverviewEventKind = z.infer<typeof TaskOverviewEventKindSchema>;
export const TaskOverviewEventSchema = z.object({
  /** 事件编号，同一需求内唯一。 */
  id: z.string(),
  at: z.string(),
  kind: TaskOverviewEventKindSchema,
  /** good 绿色、bad 红色、info 默认色。 */
  tone: z.enum(['good', 'bad', 'info']),
  text: z.string(),
  ticket: z.string().optional(),
  sessionId: z.string().optional(),
  /** 主会话登记触发时为写入的会话编号；插件推导触发时省略。 */
  by: z.string().optional(),
});
export type TaskOverviewEvent = z.infer<typeof TaskOverviewEventSchema>;

/** `task_overview_update` 的去重记录。 */
export const RecentOpSchema = z.object({ opId: z.string(), at: z.string(), revision: z.number().int().nonnegative(), result: z.string() });

/** 任务概览告警的去重记录。上下文门槛的记录保留到需求数据到期。 */
export const AlertRecordSchema = z.object({
  firstAt: z.string(),
  notifiedAt: z.string(),
  /** sent：确认已发出或已播放；unknown：回执未知（超时等），记为已尝试，不再自动重发，只留在人工待办里。缺省按 sent。 */
  outcome: z.enum(['sent', 'unknown']).optional(),
  /** 只保留仍可能排队的上下文告警，以及撤回所需的来源和接收者。 */
  queue: z.object({ sourceHostId: z.string(), sourceAgentId: z.string(), recipientId: z.string(), messageId: z.string() }).optional(),
});

export const TaskOverviewNeedFileSchema = z.object({
  version: z.literal(TASK_OVERVIEW_NEED_FILE_VERSION),
  need: z.string().regex(/^\d{1,9}$/),
  /** 主会话每次用工具写入加 1。插件推导写入的事件、`lastStage` 和 `explorerDefaults` 不加，避免后台推导让 `baseRevision` 失效。 */
  revision: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
  title: z.string(),
  summary: z.string().optional(),
  specUrl: z.string().optional(),
  ledgerUrl: z.string().optional(),
  /** 主会话所在主机和工作区。界面按工作区找需求。 */
  hostId: z.string(),
  workspaceId: z.string(),
  /** 最近一次写入的主会话编号（接班后会变）。 */
  mainAgentId: z.string(),
  /** 最近解析到的非“暂停”阶段，暂停时阶段条用它定位。 */
  lastStage: OddStageSchema.nullable().default(null),
  /** repo → phase → 登记。 */
  repoStages: z.record(z.string(), z.partialRecord(RepoPhaseSchema, RepoPhaseRecordSchema)).default({}),
  rework: z.array(ReworkRecordSchema).default([]),
  tickets: z.record(TicketKeySchema, TicketRecordSchema).default({}),
  /** agentId → 主会话的兜圈子登记。 */
  loopMarks: z.record(z.string(), LoopMarkSchema).default({}),
  alerts: z.record(z.string(), AlertRecordSchema).default({}),
  recentOps: z.array(RecentOpSchema).default([]),
  events: z.array(TaskOverviewEventSchema).default([]),
  /**
   * `<工作区>:<设备键>` → 自动选中右侧栏「任务概览」的时间。设备键由客户端生成，见 `markExplorerDefault`。
   * 按工作区记录，接班或迁移到新工作区后还能自动选中一次。
   */
  explorerDefaults: z.record(z.string(), z.string()).default({}),
  /** 需求收尾的时间；14 天后删除文件。 */
  closedAt: z.string().nullable().default(null),
});
export type TaskOverviewNeedFile = z.infer<typeof TaskOverviewNeedFileSchema>;

// ---------------------------------------------------------------------------
// 会话事实（工单 2 采集）
// ---------------------------------------------------------------------------

export const TodoItemStatusSchema = z.enum(['pending', 'in_progress', 'completed']);
export type TodoItemStatus = z.infer<typeof TodoItemStatusSchema>;
export const SessionTodoItemSchema = z.object({
  text: z.string(),
  /** ACP Provider 只有 completed 标志，没有进行中状态，这时只会是 pending 或 completed。 */
  status: TodoItemStatusSchema,
  /** Claude 的进行中描述。 */
  activeForm: z.string().optional(),
});
export type SessionTodoItem = z.infer<typeof SessionTodoItemSchema>;

export const SessionTodoSchema = z.object({
  items: z.array(SessionTodoItemSchema),
  /** 这份待办来自时间线的时间。 */
  at: z.string(),
  /** Provider 是否区分进行中状态；false 时“现在在做”标为推测。 */
  hasProgressState: z.boolean(),
});
export type SessionTodo = z.infer<typeof SessionTodoSchema>;

/** 当前一轮中同名工具调用连续失败且错误相同的计数。只保存错误文字的哈希，不保存原文和命令。 */
export const FailureStreakSchema = z.object({
  toolName: z.string(),
  errorHash: z.string(),
  count: z.number().int().positive(),
  lastAt: z.string(),
});
export type FailureStreak = z.infer<typeof FailureStreakSchema>;

/**
 * 上下文未知的原因：`not-reported` 为已有用量记录但没有 token 数（Provider 不报告用量）；
 * `no-data` 为还没有用量记录（本轮结束前暂时没有数据，例如守护进程重启后）。
 */
export const ContextUnknownReasonSchema = z.enum(['not-reported', 'no-data']);
export type ContextUnknownReason = z.infer<typeof ContextUnknownReasonSchema>;

export const SessionContextSchema = z.object({
  source: ContextSourceSchema,
  usedTokens: z.number().nonnegative().optional(),
  maxTokens: z.number().positive().optional(),
  /** 只在 source 为 unknown 时有值；旧插件不提供。 */
  unknownReason: ContextUnknownReasonSchema.optional(),
});
export type SessionContext = z.infer<typeof SessionContextSchema>;

export const SessionPendingSchema = z.object({
  id: z.string(),
  /** 权限请求或提问的标题，最多 120 字；不含命令内容。 */
  title: z.string(),
});

export const TaskOverviewSessionFactsSchema = z.object({
  agentId: z.string(),
  hostId: z.string(),
  title: z.string().nullable(),
  provider: z.string(),
  model: z.string().nullable(),
  /** 会话标签全集；推导只读 need、issue、role、paseo.parent-agent-id。 */
  labels: z.record(z.string(), z.string()).default({}),
  workspaceId: z.string().nullable(),
  /** Paseo 会话状态：initializing、idle、running、error、closed。 */
  status: z.string(),
  /** 有前台轮次或状态为 running、initializing 时为 true。后台任务（例如等 CI）不算，不参与“卡住”判定。 */
  working: z.boolean(),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  /** 最后活动时间；`activitySource` 说明来源。 */
  lastActivityAt: z.string().nullable(),
  /** `timeline`：时间线订阅的最后一个事件；`active-turn`：当前轮开始时间；`updated-at`：会话快照的 updatedAt。 */
  activitySource: z.enum(['timeline', 'active-turn', 'updated-at']),
  activeTurnStartedAt: z.string().nullable(),
  pendingPermissions: z.array(SessionPendingSchema).default([]),
  pendingQuestions: z.array(SessionPendingSchema).default([]),
  /** 最新待办；Provider 没有待办（例如云端会话）或还没写过时为 null。 */
  todo: SessionTodoSchema.nullable(),
  /** 最后一轮回复的第一段，最多 200 字。 */
  lastReply: z.object({ text: z.string().max(TASK_OVERVIEW_LIMITS.lastReplyChars), at: z.string() }).nullable(),
  failureStreak: FailureStreakSchema.nullable(),
  /** 最近的上下文压缩时间，最多保留 10 条。 */
  compactions: z.array(z.string()).max(10).default([]),
  context: SessionContextSchema,
  /** 采集时间。 */
  collectedAt: z.string(),
  /** 为 true 时会话的 Provider 已停用或不可用：不订阅、不补读，没有待办和最后回复。 */
  providerUnavailable: z.boolean().optional(),
});
export type TaskOverviewSessionFacts = z.infer<typeof TaskOverviewSessionFactsSchema>;

/**
 * 主机间 RPC：读对方主机上会话的事实。`agentIds` 中对方找不到的编号放进 `missing`；
 * 给出 `need` 时，再加上对方主机上带这个 `need`（或 `issue`）标签的未归档会话，用来找未关联任务的子会话。
 */
export const SessionFactsInputSchema = z.object({
  agentIds: z.array(z.string().min(1)).max(200),
  need: z.string().regex(/^\d{1,9}$/).optional(),
});
export type SessionFactsInput = z.infer<typeof SessionFactsInputSchema>;
export const SessionFactsOutputSchema = z.object({
  hostId: z.string(),
  collectedAt: z.string(),
  sessions: z.array(TaskOverviewSessionFactsSchema),
  /** 本机找不到的会话编号。 */
  missing: z.array(z.string()).default([]),
});
export type SessionFactsOutput = z.infer<typeof SessionFactsOutputSchema>;

// ---------------------------------------------------------------------------
// 合并请求事实（工单 3 用 GitHub 模块读取）
// ---------------------------------------------------------------------------

export const PrFactsSchema = z.object({
  url: z.string(),
  state: z.enum(['draft', 'open', 'merged', 'closed', 'unknown']),
  checks: z.enum(['pending', 'success', 'failure', 'none', 'unknown']),
  reviewDecision: z.enum(['approved', 'changes_requested', 'review_required', 'none']).default('none'),
  at: z.string(),
});
export type PrFacts = z.infer<typeof PrFactsSchema>;

// ---------------------------------------------------------------------------
// 视图（界面直接渲染）
// ---------------------------------------------------------------------------

/** 界面色调。danger 红、warn 黄、accent 蓝、wait 灰、todo 暗灰、done 绿。 */
export const ToneSchema = z.enum(['danger', 'warn', 'accent', 'wait', 'todo', 'done']);
export type Tone = z.infer<typeof ToneSchema>;

export const StageItemSchema = z.object({
  stage: OddStageSchema,
  state: z.enum(['done', 'active', 'pending']),
  /** 从这个阶段退回的次数。 */
  rework: z.number().int().nonnegative(),
});
export const StageBarSchema = z.object({
  /** 主流程 10 个阶段。 */
  items: z.array(StageItemSchema),
  /** 工作区名中的阶段；解析不出时为 null。 */
  current: OddStageSchema.nullable(),
  paused: z.boolean(),
  /** 工作区名解析不出阶段时的原因。 */
  problem: z.string().nullable(),
  repos: z.array(z.object({
    repo: z.string(),
    phases: z.array(z.object({ phase: RepoPhaseSchema, status: PhaseStatusSchema, note: z.string().optional(), url: z.string().optional() })),
  })),
});
export type StageBar = z.infer<typeof StageBarSchema>;

/** 卡点：「需要你」「在等你」「兜圈子」「疑似兜圈子」。 */
export const AttentionKindSchema = z.enum(['need-you', 'waiting-you', 'looping', 'suspect']);
export type AttentionKind = z.infer<typeof AttentionKindSchema>;
export const AttentionItemSchema = z.object({
  /** 同一卡点在多次推导中稳定的键，人工待办用来去重。 */
  key: z.string(),
  kind: AttentionKindSchema,
  /** registered：主会话登记；permission、question：会话的待处理请求（插件人工待办已覆盖）；signal：插件信号。 */
  source: z.enum(['registered', 'permission', 'question', 'signal']),
  ticket: z.string().optional(),
  ticketTitle: z.string().optional(),
  sessionId: z.string().optional(),
  hostId: z.string().optional(),
  /** 说明行全文，例如「需要你：批准<会话名>的权限请求」。 */
  text: z.string(),
});
export type AttentionItem = z.infer<typeof AttentionItemSchema>;
export const AttentionSummarySchema = z.object({
  needYou: z.number().int().nonnegative(),
  waitingYou: z.number().int().nonnegative(),
  looping: z.number().int().nonnegative(),
  /** 标题栏按钮的数字：needYou + waitingYou。 */
  badge: z.number().int().nonnegative(),
  items: z.array(AttentionItemSchema),
});
export type AttentionSummary = z.infer<typeof AttentionSummarySchema>;

export const ContextViewSchema = z.object({
  source: ContextSourceSchema,
  usedTokens: z.number().optional(),
  maxTokens: z.number().optional(),
  /** 本会话生效的阈值（smart zone 和窗口比例取较小值）；unknown 时为 null。 */
  thresholdTokens: z.number().nullable(),
  /** ok：低于阈值；near：达到阈值；unknown：没有数字。 */
  level: z.enum(['ok', 'near', 'unknown']),
  /** unknown 时的原因，见 `ContextUnknownReasonSchema`；不知道原因时省略。 */
  unknownReason: ContextUnknownReasonSchema.optional(),
  /** unknown 且当前这一轮已运行超过 `unknownReviewMinutes` 时为 true。 */
  needsManualCheck: z.boolean(),
});
export type ContextView = z.infer<typeof ContextViewSchema>;

export const LoopViewSchema = z.object({
  level: z.enum(['suspect', 'looping']),
  /** 界面问题句。 */
  problem: z.string(),
  source: z.enum(['signal', 'registered']),
});
export type LoopView = z.infer<typeof LoopViewSchema>;

export const SessionCardSchema = z.object({
  agentId: z.string(),
  hostId: z.string(),
  title: z.string(),
  role: z.string().nullable(),
  roleLabel: z.string(),
  roleGroup: z.enum(['review', 'quality', 'impl']),
  provider: z.string(),
  model: z.string().nullable(),
  state: SessionStateSchema,
  lifecycle: SessionLifecycleSchema,
  /** 被接替时的接替者会话编号。 */
  replacedBy: z.string().nullable(),
  lastActivityAt: z.string().nullable(),
  /** 现在在做；`guessed` 为 true 时是推测（Provider 没有进行中状态，或取自最后回复）。 */
  now: z.object({ text: z.string(), guessed: z.boolean() }).nullable(),
  todo: z.object({
    items: z.array(SessionTodoItemSchema),
    done: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }).nullable(),
  /** todo 为 null 时界面显示的说明，例如“这个会话没有待办清单”。 */
  todoNote: z.string().nullable(),
  loop: LoopViewSchema.nullable(),
  context: ContextViewSchema,
  pendingPermissions: z.number().int().nonnegative(),
  pendingQuestions: z.number().int().nonnegative(),
  /** 关联的工单键（一个会话可以关联多个工单）。 */
  tickets: z.array(z.string()),
  /** 事实缺失的原因：主机离线或对方插件太旧时，部分字段为空。 */
  factsNote: z.string().nullable(),
});
export type SessionCard = z.infer<typeof SessionCardSchema>;

export const TicketNodeSchema = z.object({
  key: z.string(),
  title: z.string(),
  summary: z.string().nullable(),
  repo: z.string().nullable(),
  issueUrl: z.string().nullable(),
  pr: PrFactsSchema.nullable(),
  prUrl: z.string().nullable(),
  status: TicketStatusSchema,
  /** 状态牌文字：等待时为等待种类的文字，兜圈子时为“兜圈子”或“疑似兜圈子”。 */
  label: z.string(),
  tone: ToneSchema,
  /** 说明行，例如「需要你：…」「在等你：…」「等依赖：…」；没有时为 null。 */
  line: z.string().nullable(),
  lineTone: z.enum(['danger', 'warn', 'wait', 'run', 'todo']).nullable(),
  /** 证据句。 */
  why: z.string(),
  /** auto：插件推导；root：主会话登记。 */
  whySource: z.enum(['auto', 'root']),
  waitingKind: WaitingKindSchema.nullable(),
  waitingOn: z.array(z.string()),
  dependsOn: z.array(z.string()),
  /** 依赖本工单的工单。 */
  dependents: z.array(z.string()),
  /** 正在等本工单的工单。 */
  waitedBy: z.array(z.string()),
  /** 被 2 个以上任务等待时为 true，界面金色描边。 */
  gold: z.boolean(),
  /** 分层布局中的层号；没有依赖的任务（进网格）为 null。 */
  layer: z.number().int().nonnegative().nullable(),
  /** 层内顺序（从左到右）；网格中为网格顺序。 */
  position: z.number().int().nonnegative(),
  free: z.boolean(),
  /** 活动会话待办的完成数（不计被接替的会话）。 */
  progress: z.object({ done: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).nullable(),
  loop: LoopViewSchema.nullable(),
  problem: AttentionKindSchema.nullable(),
  acceptance: z.array(AcceptanceRoundSchema),
  handoffs: z.array(HandoffRecordSchema),
  /** 关联的会话编号，活动会话在前。 */
  sessions: z.array(z.string()),
});
export type TicketNode = z.infer<typeof TicketNodeSchema>;

export const GraphSchema = z.object({
  /** 分层：每层是工单键数组，按层内顺序排列。只含参与依赖关系的工单。 */
  layers: z.array(z.array(z.string())),
  /** 没有依赖、也不被依赖的工单，按卡点、进行中、等待、未开始、完成排序。 */
  free: z.array(z.string()),
  /** 依赖边：from 是上游，to 是下游。 */
  edges: z.array(z.object({ from: z.string(), to: z.string() })),
  /** 等待边：from 是等待的工单，to 是被等的工单。不参与分层，画虚线。 */
  waitEdges: z.array(z.object({ from: z.string(), to: z.string() })),
});
export type TaskOverviewGraph = z.infer<typeof GraphSchema>;

export const HostStateSchema = z.object({
  hostId: z.string(),
  name: z.string(),
  /** ok；partial：用了缓存；offline：连不上；old-plugin：对方没有新插件，只有基础字段。 */
  state: z.enum(['ok', 'partial', 'offline', 'old-plugin']),
  error: z.string().nullable(),
  collectedAt: z.string().nullable(),
});
export type HostState = z.infer<typeof HostStateSchema>;

/** 视图的整体状态。ok 以外时，除 `status`、`message`、`workspaceId` 外其余字段可能是空值。 */
export const ViewStatusSchema = z.enum(['ok', 'no-main', 'not-registered', 'error']);
export const TaskOverviewViewSchema = z.object({
  status: ViewStatusSchema,
  /** 非 ok 时的说明文字，例如“这个工作区没有主会话”。 */
  message: z.string().nullable(),
  workspaceId: z.string(),
  need: z.object({
    key: z.string(),
    title: z.string(),
    summary: z.string().nullable(),
    specUrl: z.string().nullable(),
    ledgerUrl: z.string().nullable(),
  }).nullable(),
  hostId: z.string().nullable(),
  mainAgentId: z.string().nullable(),
  revision: z.number().int().nonnegative(),
  collectedAt: z.string(),
  hosts: z.array(HostStateSchema),
  /** 有主机不是 ok 时为 true，界面标“部分数据”。 */
  partial: z.boolean(),
  progress: z.object({
    doneTickets: z.number().int().nonnegative(),
    totalTickets: z.number().int().nonnegative(),
    todoDone: z.number().int().nonnegative(),
    todoTotal: z.number().int().nonnegative(),
    /** 待办完成比例 0–100；没有待办时为 null。 */
    percent: z.number().int().min(0).max(100).nullable(),
  }),
  stages: StageBarSchema,
  counts: z.record(TicketStatusSchema, z.number().int().nonnegative()),
  attention: AttentionSummarySchema,
  graph: GraphSchema,
  tickets: z.array(TicketNodeSchema),
  sessions: z.array(SessionCardSchema),
  /** 带本需求 `need` 标签、但没有关联工单的活动子会话。 */
  unlinked: z.array(z.string()),
  /** 最近的事件，新的在前，最多 30 条。 */
  events: z.array(TaskOverviewEventSchema),
});
export type TaskOverviewView = z.infer<typeof TaskOverviewViewSchema>;

// ---------------------------------------------------------------------------
// RPC 和订阅
// ---------------------------------------------------------------------------

const ViewInputSchema = z.object({ workspaceId: z.string().min(1) });

/** 右侧栏的完整视图。 */
export const taskOverviewView = defineRpc({ name: 'task-overview.view', input: ViewInputSchema, output: TaskOverviewViewSchema });

/** 视图订阅：订阅开始时先推一份完整视图，之后视图变化时推完整视图。Paseo 重连后自动重新订阅。 */
export const taskOverviewWatch = defineSubscription({
  name: 'task-overview.watch',
  input: ViewInputSchema,
  event: z.object({ view: TaskOverviewViewSchema }),
});

/** 复盘读取事件（只读，加入 `scripts/rpc-lib.ts` 允许列表）。 */
export const taskOverviewEvents = defineRpc({
  name: 'task-overview.events',
  input: z.object({ need: z.string().regex(/^\d{1,9}$/), since: z.string().datetime().optional() }),
  output: z.object({ need: z.string(), events: z.array(TaskOverviewEventSchema), found: z.boolean() }),
});

/** 主机间：读本机会话事实（工单 2 提供，工单 3 调用）。 */
export const taskOverviewSessionFacts = defineRpc({
  name: 'task-overview.session-facts',
  input: SessionFactsInputSchema,
  output: SessionFactsOutputSchema,
});

/**
 * 界面：记下本设备已为这个工作区自动选中过「任务概览」。`deviceKey` 由客户端生成并自己保存，
 * 同一设备每个工作区只自动做一次。返回 `already` 为 true 时客户端不要再调用 openPanel。
 */
export const taskOverviewMarkExplorerDefault = defineRpc({
  name: 'task-overview.mark-explorer-default',
  input: z.object({ workspaceId: z.string().min(1), deviceKey: z.string().min(1).max(80) }),
  output: z.object({ already: z.boolean() }),
});

/** 界面“补关联”按钮：只给主会话发消息，请它用工具登记，不直接改数据。 */
export const taskOverviewRequestLink = defineRpc({
  name: 'task-overview.request-link',
  input: z.object({ workspaceId: z.string().min(1), agentId: z.string().min(1), ticket: TicketKeySchema.optional() }),
  output: z.object({ sent: z.boolean(), reason: z.string().nullable() }),
});
