import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyPinnedWorkspace,
  computeLiveWorkspaceMetrics,
  extractWorkspaceStage,
  sortPinnedWorkspaces,
  type OrderedWorkspaceInput,
} from '../shared/workspace-order.ts';

test('置顶排序：幕僚长第 1 → 周期性任务（每日/每周/每月）→ 主会话按阶段越接近完结越靠上 → 暂停最后', () => {
  const input: OrderedWorkspaceInput[] = [
    { id: 'w-verify', hostId: 'h1', title: '2543【验证中】上游同步', pinnedAt: '2026-11-30T06:00:00Z', labels: ['主会话'] },
    { id: 'w-paused', hostId: 'h1', title: '2400【暂停】旧需求', pinnedAt: '2026-11-30T07:00:00Z', labels: ['主会话'] },
    { id: 'w-weekly', hostId: 'h1', title: '【每周】产品交互文案易用性分析', pinnedAt: '2026-11-30T05:00:00Z', labels: [] },
    { id: 'w-accept', hostId: 'h1', title: '2575【最终验收】云端磁盘', pinnedAt: '2026-11-30T01:00:00Z', labels: ['主会话'] },
    { id: 'w-chief', hostId: 'h1', title: '幕僚长', pinnedAt: '2026-11-28T01:00:00Z', labels: ['幕僚长'] },
    { id: 'w-retro-merge', hostId: 'h1', title: '2516【复盘合并中】体验审计可读性', pinnedAt: '2026-11-30T02:00:00Z', labels: ['主会话'] },
    { id: 'w-daily', hostId: 'h1', title: '【每日】度假Agent每日分析和问题修复', pinnedAt: '2026-11-30T01:00:00Z', labels: [] },
    { id: 'w-retro-review', hostId: 'h1', title: '2523【复盘待审】云端接待与交接存量单', pinnedAt: '2026-11-30T03:00:00Z', labels: ['主会话'] },
    { id: 'w-retro-impl', hostId: 'h1', title: '2579【复盘意见实施】评测残留', pinnedAt: '2026-11-30T04:00:00Z', labels: ['主会话'] },
    { id: 'w-monthly', hostId: 'h1', title: '【每月】月度复盘', pinnedAt: '2026-11-30T08:00:00Z', labels: [] },
    { id: 'w-dev', hostId: 'h1', title: '2600【开发中】新功能', pinnedAt: '2026-11-30T09:00:00Z', labels: ['主会话'] },
    { id: 'w-unknown', hostId: 'h1', title: '【额度卡片】系统错误条目也显示卡片', pinnedAt: '2026-11-30T09:00:00Z', labels: [] },
  ];

  const sorted = sortPinnedWorkspaces(input);
  assert.deepEqual(
    sorted.map(item => item.id),
    [
      'w-chief',
      'w-daily',
      'w-weekly',
      'w-monthly',
      'w-retro-merge',
      'w-retro-impl',
      'w-retro-review',
      'w-accept',
      'w-verify',
      'w-dev',
      'w-unknown',
      'w-paused',
    ],
  );
});

test('带幕僚长标签的工作区即使改了标题也永远排第一位，带 schedule 标签的周期任务排在周期组', () => {
  assert.equal(
    classifyPinnedWorkspace({
      id: 'w1',
      hostId: 'h1',
      title: '总控统筹工作区',
      pinnedAt: '2026-11-20T00:00:00Z',
      labels: ['幕僚长'],
    }).group,
    0,
  );
  assert.equal(
    classifyPinnedWorkspace({
      id: 'w2',
      hostId: 'h1',
      title: '自定义巡检',
      pinnedAt: '2026-11-20T00:00:00Z',
      labels: [],
      hasScheduleAgent: true,
    }).group,
    1,
  );
  assert.equal(extractWorkspaceStage('2575【最终验收】云端磁盘与NAS容量'), '最终验收');
  assert.equal(extractWorkspaceStage('普通工作区'), null);
});

test('computeLiveWorkspaceMetrics 跨主机计算运行中子会话与后台任务数', () => {
  const metrics = computeLiveWorkspaceMetrics([
    {
      id: 'main-1',
      hostId: 'srv_mini',
      workspaceId: 'ws-main',
      status: 'idle',
      backgroundWork: { count: 1 },
      labels: { role: 'main' },
    },
    {
      id: 'sub-remote',
      hostId: 'srv_mbp',
      workspaceId: 'ws-sub',
      status: 'running',
      parentAgent: { hostId: 'srv_mini', id: 'main-1' },
    },
    {
      id: 'sub-grandchild',
      hostId: 'srv_mbp',
      workspaceId: 'ws-sub2',
      status: 'initializing',
      labels: { 'paseo.parent-agent-id': 'sub-remote', 'paseo.parent-server-id': 'srv_mbp' },
    },
    {
      id: 'chief-1',
      hostId: 'srv_mini',
      workspaceId: 'ws-chief',
      status: 'idle',
      labels: { role: 'chief-of-staff' },
    },
  ]);

  assert.deepEqual(metrics.get('srv_mini:ws-main'), {
    selfRunning: false,
    runningChildren: 2,
    backgroundCount: 1,
    hasScheduleAgent: false,
    hasChiefAgent: false,
  });
  assert.equal(metrics.get('srv_mini:ws-chief')?.hasChiefAgent, true);
});
