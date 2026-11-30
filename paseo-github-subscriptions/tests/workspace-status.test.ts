import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {
  summarizeWorkspaceStatuses,
  type WorkspaceRowStatus,
  type WorkspaceStatusSnapshot,
} from '../shared/workspace-status.ts';
import { createWorkspaceStatusService } from '../server/modules/workspace-status/index.ts';
import { createWorkspaceStatusStore } from '../client/workspace-status/store.ts';
import { installTsxAndReactNativeHooks } from './ui/presence-panel.ts';

installTsxAndReactNativeHooks();
const { registerWorkspaceRowBadges } = await import('../client/workspace-status/badges.tsx');

test('summarizeWorkspaceStatuses 准确统计本机与跨主机运行中子孙会话、活跃心跳和后台任务', () => {
  const nowMs = Date.parse('2026-11-30T08:00:00Z');
  const result = summarizeWorkspaceStatuses({
    selfHostId: 'srv_mini',
    nowMs,
    agents: [
      {
        id: 'main-1',
        hostId: 'srv_mini',
        workspaceId: 'ws-1',
        status: 'idle',
        backgroundWork: { count: 2, runningCount: 1 },
      },
      // 同工作区子会话（运行中）
      {
        id: 'child-local',
        hostId: 'srv_mini',
        workspaceId: 'ws-1',
        status: 'running',
        labels: { 'paseo.parent-agent-id': 'main-1' },
      },
      // 跨主机子会话（运行中）+ 孙会话（空闲）
      {
        id: 'child-remote',
        hostId: 'srv_mbp',
        workspaceId: 'ws-remote',
        status: 'idle',
        activeTurn: { turnId: 't1' },
        labels: { 'paseo.parent-agent-id': 'main-1', 'paseo.parent-server-id': 'srv_mini' },
      },
      {
        id: 'grandchild-remote',
        hostId: 'srv_mbp',
        workspaceId: 'ws-remote-2',
        status: 'idle',
        labels: { 'paseo.parent-agent-id': 'child-remote', 'paseo.parent-server-id': 'srv_mbp' },
      },
      // 已归档子会话不计入
      {
        id: 'child-archived',
        hostId: 'srv_mbp',
        status: 'running',
        archivedAt: '2026-11-30T07:00:00Z',
        labels: { 'paseo.parent-agent-id': 'main-1', 'paseo.parent-server-id': 'srv_mini' },
      },
      // 另一个工作区：无子会话、有 1 挂起后台任务
      {
        id: 'main-2',
        hostId: 'srv_mini',
        workspaceId: 'ws-2',
        status: 'idle',
        backgroundWork: { count: 1, runningCount: 0 },
      },
    ],
    schedules: [
      { status: 'active', target: { type: 'agent', agentId: 'main-1' }, expiresAt: null },
      { status: 'active', target: { type: 'agent', agentId: 'main-1' }, expiresAt: '2026-11-30T07:00:00Z' }, // 已过期
      { status: 'paused', target: { type: 'agent', agentId: 'main-1' } },
      { status: 'active', target: { type: 'new-agent' } },
    ],
    subscriptions: [
      { hostId: 'srv_mini', agentId: 'main-1', expiresAt: null },
      { hostId: 'srv_mini', agentId: 'main-1', expiresAt: '2026-12-01T00:00:00Z' },
      { hostId: 'srv_mini', agentId: 'main-1', expiresAt: '2026-11-30T07:00:00Z' }, // 已过期
    ],
  });

  assert.deepEqual(result['ws-1'], {
    workspaceId: 'ws-1',
    heartbeats: 1,
    githubSubscriptions: 2,
    backgroundRunning: 1,
    backgroundTotal: 2,
    runningChildren: 2,
    totalChildren: 3,
    selfRunning: true,
  });
  assert.deepEqual(result['ws-2'], {
    workspaceId: 'ws-2',
    heartbeats: 0,
    githubSubscriptions: 0,
    backgroundRunning: 0,
    backgroundTotal: 1,
    runningChildren: 0,
    totalChildren: 0,
    selfRunning: false,
  });
});

test('summarizeWorkspaceStatuses 与 Paseo 一致：idle 但有后台任务的子会话计入运行中，error/closed 不计入', () => {
  const result = summarizeWorkspaceStatuses({
    selfHostId: 'srv_mini',
    includeAllHosts: true,
    agents: [
      {
        id: 'main-2447',
        hostId: 'srv_mini',
        workspaceId: 'ws-2447',
        status: 'idle',
        backgroundWork: { count: 1 }, // 未提供 runningCount，按 Paseo 口径视为运行中
      },
      {
        id: 'child-running',
        hostId: 'srv_mbp',
        workspaceId: 'ws-c1',
        status: 'running',
        labels: { 'paseo.parent-agent-id': 'main-2447', 'paseo.parent-server-id': 'srv_mini' },
      },
      {
        id: 'child-idle-bg',
        hostId: 'srv_mbp',
        workspaceId: 'ws-c2',
        status: 'idle',
        backgroundWork: { count: 1 },
        labels: { 'paseo.parent-agent-id': 'main-2447', 'paseo.parent-server-id': 'srv_mini' },
      },
      {
        id: 'child-error-bg',
        hostId: 'srv_mbp',
        workspaceId: 'ws-c3',
        status: 'error',
        backgroundWork: { count: 1 },
        labels: { 'paseo.parent-agent-id': 'main-2447', 'paseo.parent-server-id': 'srv_mini' },
      },
      {
        id: 'child-closed',
        hostId: 'srv_mbp',
        workspaceId: 'ws-c4',
        status: 'closed',
        backgroundWork: { count: 1 },
        labels: { 'paseo.parent-agent-id': 'main-2447', 'paseo.parent-server-id': 'srv_mini' },
      },
    ],
    schedules: [],
  });

  assert.equal(result['ws-2447']?.runningChildren, 2);
  assert.equal(result['ws-2447']?.backgroundRunning, 1);
  assert.equal(result['ws-2447']?.backgroundTotal, 1);
  assert.equal(result['ws-2447']?.selfRunning, true);
  assert.equal(result['ws-c2']?.selfRunning, true);
  assert.equal(result['ws-c2']?.backgroundRunning, 1);
});

test('workspaceStatusService 缓存短周期快照并在停止后不再写入', async () => {
  let calls = 0;
  let now = Date.parse('2026-11-30T08:00:00Z');
  const service = createWorkspaceStatusService(
    async () => ({
      async collect() {
        calls += 1;
        return {
          selfHostId: 'srv_mini',
          agents: [{ id: 'a1', hostId: 'srv_mini', workspaceId: 'ws-1', status: 'idle' }],
          schedules: [{ status: 'active', target: { type: 'agent', agentId: 'a1' } }],
          partialHosts: ['MacBook Pro'],
        };
      },
    }),
    { now: () => now, cacheTtlMs: 5_000 },
  );

  const first = await service.snapshot();
  const second = await service.snapshot();
  assert.equal(calls, 1);
  assert.deepEqual(first, second);
  assert.deepEqual(first.partialHosts, ['MacBook Pro']);
  assert.equal(first.workspaces['ws-1']?.heartbeats, 1);

  now += 6_000;
  await service.snapshot();
  assert.equal(calls, 2);

  service.stop();
  const afterStop = await service.snapshot();
  assert.deepEqual(afterStop.workspaces, {});
});

test('registerWorkspaceRowBadges 注册四项侧栏「显示」图标+数字徽标并按状态渲染或隐藏', async () => {
  const snapshot: WorkspaceStatusSnapshot = {
    updatedAt: '2026-11-30T08:00:00Z',
    partialHosts: [],
    workspaces: {
      'ws-busy': {
        workspaceId: 'ws-busy',
        heartbeats: 2,
        githubSubscriptions: 3,
        backgroundRunning: 1,
        backgroundTotal: 3,
        runningChildren: 2,
        totalChildren: 4,
        selfRunning: false,
      },
      'ws-bg-idle': {
        workspaceId: 'ws-bg-idle',
        heartbeats: 0,
        githubSubscriptions: 0,
        backgroundRunning: 0,
        backgroundTotal: 2,
        runningChildren: 0,
        totalChildren: 0,
        selfRunning: false,
      },
      'ws-quiet': {
        workspaceId: 'ws-quiet',
        heartbeats: 0,
        githubSubscriptions: 0,
        backgroundRunning: 0,
        backgroundTotal: 0,
        runningChildren: 0,
        totalChildren: 0,
        selfRunning: false,
      },
    },
  };

  const store = createWorkspaceStatusStore({ rpc: async () => snapshot } as never, { pollIntervalMs: 60_000 });
  await store.refresh();

  const registered: Array<{ id: string; title: string; icon: unknown; Component: React.ComponentType<any> }> = [];
  const removed: string[] = [];
  const fakeClient = {
    addWorkspaceRowBadgeItem(entry: { id: string; title: string; icon: unknown; Component: React.ComponentType<any> }) {
      registered.push(entry);
      return () => { removed.push(entry.id); };
    },
  };

  const disposeBadges = registerWorkspaceRowBadges(fakeClient as never, store);
  assert.deepEqual(
    registered.map(item => ({ id: item.id, title: item.title })),
    [
      { id: 'running-children', title: '运行中子会话' },
      { id: 'heartbeats', title: '心跳' },
      { id: 'background-work', title: '后台任务' },
      { id: 'github-subscriptions', title: 'GitHub 订阅' },
    ],
  );

  // 直接用简化 hook 调度器渲染 4 个图标+数字徽标组件，核对数字 label、tone 和 0 计数隐藏
  const internals = (React as unknown as { __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: Record<string, unknown> } })
    .__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const prevH = internals?.H;
  const renderBadge = (Component: React.ComponentType<any>, workspaceId: string) => {
    if (internals) {
      internals.H = {
        useSyncExternalStore: (_sub: unknown, get: () => unknown) => get(),
      };
    }
    try {
      return (Component as (props: { workspaceId: string }) => React.ReactElement<{ icon?: unknown; label?: string; tone?: string; accessibilityLabel?: string }> | null)({ workspaceId });
    } finally {
      if (internals && prevH) internals.H = prevH;
    }
  };

  const [childrenItem, hbItem, bgItem, ghItem] = registered as [
    typeof registered[number],
    typeof registered[number],
    typeof registered[number],
    typeof registered[number],
  ];

  const busyChildren = renderBadge(childrenItem.Component, 'ws-busy');
  assert.equal(busyChildren?.props.icon, 'Bot');
  assert.equal(busyChildren?.props.label, '2');
  assert.equal(busyChildren?.props.tone, 'info');
  assert.equal(busyChildren?.props.accessibilityLabel, '2 个子会话运行中');

  const busyHb = renderBadge(hbItem.Component, 'ws-busy');
  assert.equal(busyHb?.props.icon, 'HeartPulse');
  assert.equal(busyHb?.props.label, '2');
  assert.equal(busyHb?.props.tone, 'muted');
  assert.equal(busyHb?.props.accessibilityLabel, '2 个活跃心跳');

  const busyBg = renderBadge(bgItem.Component, 'ws-busy');
  assert.equal(busyBg?.props.icon, 'Layers');
  assert.equal(busyBg?.props.label, '1');
  assert.equal(busyBg?.props.tone, 'info');

  const idleBg = renderBadge(bgItem.Component, 'ws-bg-idle');
  assert.equal(idleBg?.props.icon, 'Layers');
  assert.equal(idleBg?.props.label, '2');
  assert.equal(idleBg?.props.tone, 'muted');

  const busyGh = renderBadge(ghItem.Component, 'ws-busy');
  assert.equal(typeof (busyGh?.props.icon as { svg?: string })?.svg, 'string');
  assert.equal(busyGh?.props.label, '3');
  assert.equal(busyGh?.props.tone, 'muted');
  assert.equal(busyGh?.props.accessibilityLabel, '3 个 GitHub 订阅');

  assert.equal(renderBadge(childrenItem.Component, 'ws-quiet'), null);
  assert.equal(renderBadge(hbItem.Component, 'ws-quiet'), null);
  assert.equal(renderBadge(bgItem.Component, 'ws-quiet'), null);
  assert.equal(renderBadge(ghItem.Component, 'ws-quiet'), null);

  // 确认 getRow 返回准确数据
  const row: WorkspaceRowStatus | null = store.getRow('ws-busy');
  assert.equal(row?.runningChildren, 2);
  assert.equal(row?.githubSubscriptions, 3);

  disposeBadges();
  store.dispose();
  assert.deepEqual(removed, ['running-children', 'heartbeats', 'background-work', 'github-subscriptions']);
});
