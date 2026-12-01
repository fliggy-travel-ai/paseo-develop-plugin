import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GetInputSchema,
  RegisterInputSchema,
  TASK_OVERVIEW_DEFAULTS,
  TaskOverviewViewSchema,
  UpdateInputSchema,
  isHttpsUrl,
  taskOverviewEvents,
  taskOverviewMarkExplorerDefault,
  taskOverviewRequestLink,
  taskOverviewSessionFacts,
  taskOverviewView,
  taskOverviewWatch,
  type TaskOverviewSessionFacts,
} from '../shared/task-overview.ts';
import {
  contextLevel,
  deriveTicketStatus,
  emptyTaskOverviewView,
  issueLabelMatches,
  loopState,
  needKeyOf,
  nowDoing,
  registeredNeedYou,
  roleGroupOf,
  sessionState,
  type TicketSession,
} from '../shared/task-overview-derive.ts';
import { NOW, OK_HOSTS, SPEC, facts, iso, issueUrl, needFile, running, ticket, view } from './task-overview-fixture.ts';

const session = (extra: Partial<TicketSession> = {}): TicketSession => ({
  agentId: 'a1', title: '实现会话', roleGroup: 'impl', state: 'idle', lifecycle: 'active', pendingPermissions: 0, pendingQuestions: 0, ...extra,
});
const derive = (registered: Parameters<typeof deriveTicketStatus>[0]['ticket']['registered'], sessions: TicketSession[], openUpstream: string[] = []) =>
  deriveTicketStatus({ ticket: { registered }, sessions, openUpstream, titleOf: key => `任务${key}`, hasInactiveSessions: false });
const reg = (state: 'blocked' | 'waiting' | 'done', extra = {}) => ({ state, waitingOn: [], at: iso(5), by: 'agent_main', ...extra });

test('RPC 和订阅名符合 Paseo 命名规则，名称稳定', () => {
  const names = [taskOverviewView, taskOverviewWatch, taskOverviewEvents, taskOverviewSessionFacts, taskOverviewMarkExplorerDefault, taskOverviewRequestLink].map(item => item.name);
  assert.deepEqual(names, [
    'task-overview.view', 'task-overview.watch', 'task-overview.events', 'task-overview.session-facts',
    'task-overview.mark-explorer-default', 'task-overview.request-link',
  ]);
  for (const name of names) assert.match(name, /^[a-z][a-z0-9._-]*$/);
});

test('工具输入：登记拓扑校验工单键、重复键和 removeMissing', () => {
  const ok = RegisterInputSchema.parse({ title: '比价页面', tickets: [{ key: '101', title: '后端', dependsOn: [] }, { key: '102', title: '前端', dependsOn: ['101'] }] });
  assert.equal(ok.removeMissing, false);
  assert.equal(RegisterInputSchema.safeParse({ title: 'x', tickets: [{ key: 'Bad Key', title: 'x' }] }).success, false);
  assert.equal(RegisterInputSchema.safeParse({ title: 'x', tickets: [{ key: 'a', title: 'x' }, { key: 'a', title: 'y' }] }).success, false);
  assert.equal(RegisterInputSchema.safeParse({ title: 'x', tickets: [], removeMissing: true }).success, false);
  assert.equal(RegisterInputSchema.safeParse({ title: 'x', tickets: [], removeMissing: true, baseRevision: 2 }).success, true);
  assert.equal('need' in RegisterInputSchema.parse({ title: 'x', tickets: [], need: '1' }), false, '需求键不在输入中');
});

test('工具输入：状态登记缺必填字段时整批拒绝；stage 只接受按仓库细分阶段', () => {
  assert.equal(UpdateInputSchema.safeParse({ changes: [{ op: 'ticket.state', ticket: 'a', state: 'blocked' }] }).success, false);
  assert.equal(UpdateInputSchema.safeParse({ changes: [{ op: 'ticket.state', ticket: 'a', state: 'waiting', waitingKind: 'merge' }] }).success, false);
  assert.equal(UpdateInputSchema.safeParse({ changes: [
    { op: 'ticket.state', ticket: 'a', state: 'blocked', blockedNeeds: '批准预发库写入' },
    { op: 'ticket.state', ticket: 'b', state: 'waiting', waitingKind: 'merge', waitingFor: '等合并' },
    { op: 'stage', repo: 'harness', phase: 'test', status: 'active' },
    { op: 'rework', from: '验证中', to: '开发中', note: '验收退回' },
    { op: 'loop', sessionId: 'a1', level: 'looping', problem: '重复超时' },
  ] }).success, true);
  assert.equal(UpdateInputSchema.safeParse({ changes: [{ op: 'stage', stage: 'build', status: 'active' }] }).success, false, '旧的需求级阶段不再接受');
  assert.equal(UpdateInputSchema.safeParse({ changes: [{ op: 'rework', from: 'build', to: 'test', note: 'x' }] }).success, false);
  assert.equal(UpdateInputSchema.safeParse({ changes: [] }).success, false);
  assert.deepEqual(GetInputSchema.parse({}).include, []);
});

test('工单状态推导按第 4.1 节顺序取第一条成立的规则', () => {
  const permission = session({ pendingPermissions: 1, title: '迁移会话' });
  const question = session({ pendingQuestions: 1, title: '文案会话' });
  const runningImpl = session({ state: 'running' });
  const runningReview = session({ agentId: 'r', roleGroup: 'review', state: 'running' });
  const runningQuality = session({ agentId: 'q', roleGroup: 'quality', state: 'running' });

  // 1 登记被阻塞优先于一切
  let d = derive(reg('blocked', { blockedNeeds: '批准预发库写入' }), [permission, question, runningImpl]);
  assert.equal(d.status, 'blocked');
  assert.equal(d.line, '需要你：批准预发库写入');
  assert.deepEqual(d.attention, { kind: 'need-you', source: 'registered' });
  // 2 待审批权限优先于登记等待
  d = derive(reg('waiting', { waitingKind: 'merge', waitingFor: '合并' }), [permission]);
  assert.equal(d.status, 'blocked');
  assert.equal(d.line, '需要你：批准迁移会话的权限请求');
  assert.equal(d.attention?.source, 'permission');
  // 3 登记等待优先于待答提问
  d = derive(reg('waiting', { waitingKind: 'dependency', waitingFor: '预发环境', waitingOn: ['env'] }), [question]);
  assert.equal(d.status, 'waiting');
  assert.equal(d.waitingKind, 'dependency');
  assert.equal(d.line, '等 任务env：预发环境');
  assert.equal(d.attention, null);
  d = derive(reg('waiting', { waitingKind: 'user', waitingFor: '确认文案' }), []);
  assert.equal(d.line, '在等你：确认文案');
  assert.equal(d.attention?.kind, 'waiting-you');
  // 4 待答提问优先于登记完成
  d = derive(reg('done'), [question]);
  assert.equal(d.status, 'waiting');
  assert.equal(d.line, '在等你：回答文案会话的提问');
  // 5 登记完成优先于运行状态
  d = derive(reg('done'), [runningImpl]);
  assert.equal(d.status, 'done');
  // 6 评审中：有运行中的评审会话，没有运行中的实现会话
  assert.equal(derive(null, [runningReview, session()]).status, 'reviewing');
  assert.equal(derive(null, [runningReview, runningImpl]).status, 'doing');
  // 7 验证中
  assert.equal(derive(null, [runningQuality]).status, 'verifying');
  assert.equal(derive(null, [runningQuality, runningImpl]).status, 'doing');
  // 评审优先于验证
  assert.equal(derive(null, [runningQuality, runningReview]).status, 'reviewing');
  // 8 卡住仍算运行
  assert.equal(derive(null, [session({ state: 'stuck' })]).status, 'doing');
  // 9 有活动会话都空闲
  d = derive(null, [session()]);
  assert.equal(d.status, 'waiting');
  assert.equal(d.waitingKind, 'root');
  assert.equal(d.line, '等主会话：子会话已结束本轮');
  // 被接替的会话不参与
  assert.equal(derive(null, [session({ state: 'running', lifecycle: 'replaced' })]).status, 'todo');
  // 10 没有会话
  d = derive(null, [], ['后端']);
  assert.equal(d.status, 'todo');
  assert.equal(d.line, '等依赖：后端');
  assert.equal(d.attention, null, '等依赖不计入卡点');
  assert.equal(derive(null, []).line, null);
});

test('角色分组：review、quality 以外都算实现会话', () => {
  assert.equal(roleGroupOf('review'), 'review');
  assert.equal(roleGroupOf('quality'), 'quality');
  for (const role of ['module', 'ui', 'scheme', 'delivery', undefined, 'other']) assert.equal(roleGroupOf(role), 'impl');
});

test('会话状态：归档、关闭、失败、等待、卡住、运行中、空闲', () => {
  const t = TASK_OVERVIEW_DEFAULTS;
  assert.equal(sessionState(facts('a', { archivedAt: iso(1), status: 'running', working: true }), t, NOW), 'archived');
  assert.equal(sessionState(facts('a', { status: 'closed' }), t, NOW), 'closed');
  assert.equal(sessionState(facts('a', { status: 'error' }), t, NOW), 'error');
  assert.equal(sessionState(running('a', { pendingQuestions: [{ id: 'q', title: '选文案' }] }), t, NOW), 'waiting');
  assert.equal(sessionState(running('a', { lastActivityAt: iso(16) }), t, NOW), 'stuck');
  assert.equal(sessionState(running('a', { lastActivityAt: iso(14) }), t, NOW), 'running');
  assert.equal(sessionState(facts('a'), t, NOW), 'idle');
});

test('上下文阈值：取 smart zone 与窗口比例中较小值，未知时按运行时间提示人工检查', () => {
  const t = TASK_OVERVIEW_DEFAULTS;
  const near = contextLevel(facts('a', { context: { source: 'provider', usedTokens: 210_000, maxTokens: 256_000 } }), t, NOW);
  assert.equal(near.thresholdTokens, 204_800);
  assert.equal(near.level, 'near');
  const ok = contextLevel(facts('a', { context: { source: 'provider', usedTokens: 418_000, maxTokens: 1_000_000 } }), t, NOW);
  assert.equal(ok.thresholdTokens, 500_000);
  assert.equal(ok.level, 'ok');
  assert.equal(contextLevel(facts('a', { context: { source: 'estimate-input', usedTokens: 520_000 } }), t, NOW).level, 'near');
  const unknown = contextLevel(facts('a', { activeTurnStartedAt: iso(46), context: { source: 'unknown', unknownReason: 'not-reported' } }), t, NOW);
  assert.equal(unknown.level, 'unknown');
  assert.equal(unknown.needsManualCheck, true);
  assert.equal(unknown.unknownReason, 'not-reported');
  assert.equal(contextLevel(facts('a', { activeTurnStartedAt: iso(44) }), t, NOW).needsManualCheck, false);
  // 从本轮开始时间起算：守护进程重启后，旧会话刚开始新一轮时不提示；没有进行中的轮次也不提示。
  assert.equal(contextLevel(facts('a', { createdAt: iso(600), activeTurnStartedAt: iso(1) }), t, NOW).needsManualCheck, false);
  assert.equal(contextLevel(facts('a', { createdAt: iso(600), activeTurnStartedAt: null }), t, NOW).needsManualCheck, false);
});

test('兜圈子：确定性信号标疑似，主会话登记确认或解除', () => {
  const t = TASK_OVERVIEW_DEFAULTS;
  const streak = (count: number, minutesAgo = 2) => ({ failureStreak: { toolName: 'Bash', errorHash: 'h1', count, lastAt: iso(minutesAgo) } });
  assert.equal(loopState(facts('a', streak(2)), undefined, t, NOW), null);
  assert.equal(loopState(facts('a', streak(3)), undefined, t, NOW)?.level, 'suspect');
  assert.equal(loopState(facts('a', { compactions: [iso(5), iso(20)] }), undefined, t, NOW)?.level, 'suspect');
  assert.equal(loopState(facts('a', { compactions: [iso(5), iso(40)] }), undefined, t, NOW), null);
  const looping = loopState(facts('a'), { level: 'looping', problem: '重复超时', at: iso(1), by: 'm' }, t, NOW);
  assert.deepEqual(looping, { level: 'looping', problem: '重复超时', source: 'registered' });
  // 解除后，登记之前的信号不再算；之后的新信号仍算
  assert.equal(loopState(facts('a', streak(3, 10)), { level: 'none', at: iso(5), by: 'm' }, t, NOW), null);
  assert.equal(loopState(facts('a', streak(4, 1)), { level: 'none', at: iso(5), by: 'm' }, t, NOW)?.level, 'suspect');
});

test('现在在做：进行中项优先，ACP 取第一条未完成项为推测，没有待办时取最后回复', () => {
  assert.deepEqual(nowDoing(facts('a', { todo: { at: iso(1), hasProgressState: true, items: [
    { text: '写测试', status: 'completed' }, { text: '补缓存测试', status: 'in_progress', activeForm: '正在补缓存测试' }] } })),
  { text: '正在补缓存测试', guessed: false });
  assert.deepEqual(nowDoing(facts('a', { todo: { at: iso(1), hasProgressState: false, items: [
    { text: '读需求', status: 'completed' }, { text: '写方案', status: 'pending' }] } })), { text: '写方案', guessed: true });
  assert.deepEqual(nowDoing(facts('a', { lastReply: { text: '已推送', at: iso(1) } })), { text: '已推送', guessed: true });
  assert.equal(nowDoing(facts('a')), null);
});

test('需求键和 issue 标签匹配', () => {
  assert.equal(needKeyOf({ role: 'main', need: '2643' }), '2643');
  assert.equal(needKeyOf({ role: 'main', issue: '2643' }), '2643', '容量迁移的新主会话只有 issue 标签');
  assert.equal(needKeyOf({ role: 'main', issue: 'org/repo#1' }), null);
  assert.equal(issueLabelMatches('101', issueUrl(101), SPEC), true);
  assert.equal(issueLabelMatches('101', issueUrl(101, 'example-org/other'), SPEC), false, '纯编号只指需求单所在仓库');
  assert.equal(issueLabelMatches('example-org/other#101', issueUrl(101, 'example-org/other'), SPEC), true);
  assert.equal(issueLabelMatches('example-org/other#102', issueUrl(101, 'example-org/other'), SPEC), false);
  assert.equal(issueLabelMatches(undefined, issueUrl(101), SPEC), false);
});

test('视图：关联、推导、等待边、金色描边、卡点和进度', () => {
  const file = needFile([
    ticket('be', { title: '后端比价服务', issueUrl: issueUrl(101) }),
    ticket('fe', { title: '前端比价页面', sessions: ['fe1', 'rev1'] }),
    ticket('mig', { title: '数据迁移脚本', sessions: ['mig1'] }),
    ticket('env', { title: '预发验收环境', dependsOn: ['mig'], sessions: ['env1'] }),
    ticket('qa1', { title: '真机验收一', dependsOn: ['be', 'fe'], sessions: ['qa1'],
      registered: { state: 'waiting', waitingKind: 'dependency', waitingFor: '预发验收环境', waitingOn: ['env'], at: iso(3), by: 'agent_main' } }),
    ticket('qa2', { title: '真机验收二', dependsOn: ['be', 'fe'],
      registered: { state: 'waiting', waitingKind: 'dependency', waitingFor: '预发验收环境', waitingOn: ['env'], at: iso(3), by: 'agent_main' } }),
    ticket('copy', { title: '文案校对', sessions: ['copy1'] }),
  ]);
  const sessionFacts: TaskOverviewSessionFacts[] = [
    running('be1', { labels: { need: '2643', role: 'module', issue: '101' }, todo: { at: iso(1), hasProgressState: true, items: [
      { text: '实现接口', status: 'completed' }, { text: '补测试', status: 'in_progress', activeForm: '正在补测试' }] } }),
    facts('fe1', { labels: { need: '2643', role: 'module' } }),
    running('rev1', { labels: { need: '2643', role: 'review' } }),
    facts('mig1', { pendingPermissions: [{ id: 'p', title: '写预发库' }], title: '迁移会话' }),
    running('env1', { labels: { need: '2643', role: 'quality' } }),
    facts('qa1', { labels: { need: '2643', role: 'quality' } }),
    facts('copy1', { pendingQuestions: [{ id: 'q', title: '选文案' }], title: '文案会话' }),
    running('loose', { labels: { need: '2643', role: 'module' } }),
    facts('other', { labels: { need: '9999', role: 'module' } }),
    running('agent_main', { labels: { need: '2643', role: 'main' } }),
  ];
  const result = view(file, sessionFacts);
  TaskOverviewViewSchema.parse(result);
  const node = (key: string) => result.tickets.find(item => item.key === key)!;

  assert.equal(node('be').status, 'doing');
  assert.deepEqual(node('be').sessions, ['be1'], 'issue 标签自动关联');
  assert.equal(node('be').line, '正在补测试');
  assert.deepEqual(node('be').progress, { done: 1, total: 2 });
  assert.equal(node('fe').status, 'reviewing');
  assert.equal(node('mig').status, 'blocked');
  assert.equal(node('mig').line, '需要你：批准迁移会话的权限请求');
  assert.equal(node('env').status, 'verifying');
  assert.equal(node('qa1').label, '等依赖');
  assert.equal(node('copy').status, 'waiting');
  assert.equal(node('copy').tone, 'warn');

  assert.deepEqual(node('env').waitedBy, ['qa1', 'qa2']);
  assert.equal(node('env').gold, true);
  assert.equal(node('be').gold, false);
  assert.deepEqual(result.graph.waitEdges, [{ from: 'qa1', to: 'env' }, { from: 'qa2', to: 'env' }]);
  assert.deepEqual(result.graph.free, ['copy']);
  assert.deepEqual(result.graph.layers, [['be', 'fe', 'mig'], ['qa1', 'qa2', 'env']]);

  assert.deepEqual(result.unlinked, ['loose']);
  assert.equal(result.sessions.some(card => card.agentId === 'agent_main'), false, '主会话不进子会话卡片');
  assert.equal(result.attention.needYou, 1);
  assert.equal(result.attention.waitingYou, 1);
  assert.equal(result.attention.badge, 2);
  assert.equal(result.counts.doing, 1);
  assert.equal(result.counts.waiting, 3);
  assert.equal(result.stages.current, '开发中');
  assert.equal(registeredNeedYou(result.attention).length, 0, '权限请求已由人工待办覆盖');
});

test('视图：登记的被阻塞进入人工待办；被接替会话淡化；疑似兜圈子覆盖说明行', () => {
  const file = needFile([
    ticket('a', { title: '部署', registered: { state: 'blocked', blockedNeeds: '在控制台开通权限', waitingOn: [], at: iso(2), by: 'agent_main' } }),
    ticket('b', { title: '后端', sessions: ['old', 'new'], handoffs: [{ from: 'old', to: 'new', kind: 'replace', at: iso(30) }] }),
    ticket('c', { title: '压测', sessions: ['perf'] }),
  ]);
  const result = view(file, [
    running('old'),
    facts('new'),
    running('perf', { labels: { need: '2643', role: 'quality' }, failureStreak: { toolName: 'Bash', errorHash: 'h', count: 3, lastAt: iso(1) } }),
  ]);
  const node = (key: string) => result.tickets.find(item => item.key === key)!;
  assert.equal(registeredNeedYou(result.attention).length, 1);
  assert.equal(registeredNeedYou(result.attention)[0]!.text, '需要你：在控制台开通权限');
  const old = result.sessions.find(card => card.agentId === 'old')!;
  assert.equal(old.lifecycle, 'replaced');
  assert.equal(old.replacedBy, 'new');
  assert.equal(node('b').status, 'waiting', '被接替的运行中会话不参与推导');
  assert.deepEqual(node('b').sessions, ['new', 'old']);
  assert.equal(node('c').status, 'verifying');
  assert.equal(node('c').label, '疑似兜圈子');
  assert.equal(node('c').problem, 'suspect');
  assert.match(node('c').line ?? '', /^疑似兜圈子：同名工具 Bash 连续失败 3 次/);
  assert.equal(result.attention.looping, 1);
  assert.equal(result.attention.badge, 1);
});

test('被接替：接替者的父会话标签指向它，且同属一个工单；主会话登记优先；不同工单或接替者已归档不算', () => {
  const parentOf = (parent: string, extra: Partial<TaskOverviewSessionFacts> = {}) => ({ labels: { need: '2643', role: 'module', 'paseo.parent-agent-id': parent }, ...extra });
  const result = view(needFile([
    ticket('a', { sessions: ['old', 'new'] }),
    ticket('b', { sessions: ['lead'] }),
    ticket('c', { sessions: ['helper'] }),
    ticket('d', { sessions: ['prev', 'next', 'registered'], handoffs: [{ from: 'prev', to: 'registered', kind: 'replace', at: iso(5) }] }),
    ticket('e', { sessions: ['keep', 'gone'] }),
  ]), [
    running('old'),
    running('new', parentOf('old')),
    running('lead'),
    running('helper', parentOf('lead')),
    facts('prev'),
    running('next', parentOf('prev')),
    running('registered'),
    running('keep'),
    facts('gone', parentOf('keep', { archivedAt: iso(1) })),
  ]);
  const card = (id: string) => result.sessions.find(item => item.agentId === id)!;
  assert.equal(card('old').lifecycle, 'replaced');
  assert.equal(card('old').replacedBy, 'new');
  assert.equal(card('new').lifecycle, 'active');
  assert.equal(result.tickets.find(item => item.key === 'a')!.status, 'doing', '被接替的会话不参与推导');
  assert.equal(card('lead').lifecycle, 'active', '不同工单的父子会话不算接替');
  assert.equal(card('prev').replacedBy, 'registered', '主会话登记优先于父会话标签');
  assert.equal(card('keep').lifecycle, 'active', '接替者已归档时不算');
});

test('在等你优先于疑似兜圈子：状态牌和说明行保留「在等你」，兜圈子作为次要标记', () => {
  const streak = { toolName: 'Bash', errorHash: 'h', count: 3, lastAt: iso(1) };
  const result = view(needFile([
    ticket('ask', { sessions: ['q'] }),
    ticket('reg', { sessions: ['r'], registered: { state: 'waiting', waitingKind: 'user', waitingFor: '确认文案', waitingOn: [], at: iso(2), by: 'agent_main' } }),
  ]), [
    running('q', { pendingQuestions: [{ id: 'q1', title: '选哪个' }], failureStreak: streak }),
    running('r', { failureStreak: streak }),
  ]);
  for (const key of ['ask', 'reg']) {
    const node = result.tickets.find(item => item.key === key)!;
    assert.equal(node.label, '在等你');
    assert.equal(node.tone, 'warn');
    assert.match(node.line ?? '', /^在等你：/);
    assert.equal(node.problem, 'waiting-you');
    assert.equal(node.loop?.level, 'suspect', '兜圈子留作次要标记');
  }
  assert.equal(result.attention.waitingYou, 2);
});

test('登记的链接只接受 https', () => {
  assert.equal(isHttpsUrl('https://github.com/o/r/pull/1'), true);
  assert.equal(isHttpsUrl('http://github.com/o/r/pull/1'), false);
  assert.equal(isHttpsUrl('javascript:alert(1)'), false);
  assert.equal(isHttpsUrl('file:///etc/passwd'), false);
  assert.equal(isHttpsUrl(null), false);
  const base = { title: '需求', tickets: [{ key: 't1', title: '任务' }] };
  assert.equal(RegisterInputSchema.safeParse({ ...base, specUrl: 'https://example.com/spec' }).success, true); // scan-allow
  assert.equal(RegisterInputSchema.safeParse({ ...base, specUrl: 'http://example.com/spec' }).success, false); // scan-allow
  assert.equal(RegisterInputSchema.safeParse({ ...base, tickets: [{ key: 't1', title: '任务', prUrl: 'javascript:alert(1)' }] }).success, false);
  assert.equal(UpdateInputSchema.safeParse({ changes: [{ op: 'ticket.pr', ticket: 't1', prUrl: 'ftp://example.com/x' }] }).success, false); // scan-allow
  assert.equal(UpdateInputSchema.safeParse({ changes: [{ op: 'acceptance', ticket: 't1', round: 1, result: 'passed', evidence: ['http://example.com/v'] }] }).success, false); // scan-allow
});

test('视图：读不到事实的关联会话不会被当成未开始；空视图通过校验', () => {
  const result = view(needFile([ticket('a', { sessions: ['gone'] })]), [], {
    hosts: [...OK_HOSTS, { hostId: 'srv_book', name: '主机二', state: 'offline', error: '超时', collectedAt: null }],
  });
  assert.equal(result.tickets[0]!.status, 'waiting');
  assert.equal(result.partial, true);
  const empty = emptyTaskOverviewView({ workspaceId: 'ws', status: 'no-main', message: '这个工作区没有主会话', nowMs: NOW });
  TaskOverviewViewSchema.parse(empty);
  assert.equal(empty.attention.badge, 0);
});
