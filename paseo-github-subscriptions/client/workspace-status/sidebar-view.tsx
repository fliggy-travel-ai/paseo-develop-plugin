import type { PluginWorkspaceSnapshot } from '@getpaseo/plugin';
import {
  useWorkspace,
  useWorkspaces,
  type PluginClientContext,
  type PluginSidebarViewProps,
  type WorkspaceRef,
} from '@getpaseo/plugin/client';
import { Icon } from '@getpaseo/plugin/client/ui';
import { useSyncExternalStore } from 'react';
import { ActivityIndicator, Pressable, ScrollView, Text, View } from 'react-native';
import { classifyPinnedWorkspace, type OrderedWorkspaceInput } from '../../shared/workspace-order.ts';
import type { WorkspaceStatusStore } from './store.ts';

function toOrderedInput(workspace: PluginWorkspaceSnapshot): OrderedWorkspaceInput {
  return {
    id: workspace.id,
    hostId: workspace.hostId,
    title: workspace.title || workspace.name,
    pinnedAt: workspace.pinnedAt,
    labels: workspace.labels,
  };
}

function comparePinnedSnapshots(left: PluginWorkspaceSnapshot, right: PluginWorkspaceSnapshot): number {
  const a = classifyPinnedWorkspace(toOrderedInput(left));
  const b = classifyPinnedWorkspace(toOrderedInput(right));
  if (a.group !== b.group) return a.group - b.group;
  if (a.subRank !== b.subRank) return a.subRank - b.subRank;
  const pinOrder = (right.pinnedAt ?? '').localeCompare(left.pinnedAt ?? '');
  if (pinOrder !== 0) return pinOrder;
  return (left.title || left.name).localeCompare(right.title || right.name, 'zh-CN');
}

function statusDotColor(
  workspace: PluginWorkspaceSnapshot,
  theme: PluginSidebarViewProps['theme'],
): string {
  if (workspace.indicator === 'needs_input') return theme.colors.statusWarning;
  if (workspace.indicator === 'failed') return theme.colors.statusDanger;
  if (workspace.indicator === 'attention') return theme.colors.accent;
  return theme.colors.foregroundMuted;
}

/**
 * 自定义侧栏视图：
 * - 置顶按「幕僚长 → 周期性任务 → 其他主会话（越接近完结排越上面）」排序；
 * - 主会话自身运行中或有运行中子孙会话（含跨主机）时，行左侧均显示转圈动效；
 * - 行下方展示运行中子会话数、心跳数和后台任务数。
 */
export function registerOrderedSidebarView(
  client: PluginClientContext,
  store: WorkspaceStatusStore,
): () => void {
  if (typeof client.addSidebarView !== 'function') return () => {};

  function OrderedWorkspaceRow({
    workspaceRef,
    theme,
    layout,
    active,
    navigation,
    dismiss,
  }: PluginSidebarViewProps & { workspaceRef: WorkspaceRef }) {
    const workspace = useWorkspace(workspaceRef);
    const statusSnapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
    if (!workspace) return null;

    const status = statusSnapshot?.workspaces[workspace.id] ?? null;
    const runningChildren = status?.runningChildren ?? 0;
    const heartbeats = status?.heartbeats ?? 0;
    const backgroundRunning = status?.backgroundRunning ?? 0;
    const backgroundTotal = status?.backgroundTotal ?? 0;
    const effectiveRunning = workspace.indicator === 'running' || Boolean(status?.selfRunning) || runningChildren > 0;
    const selected = active.workspace?.key === workspace.ref.key;
    const title = workspace.title || workspace.name;

    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={title}
        onPress={() => {
          navigation.openWorkspace(workspace.ref);
          if (layout.compact) dismiss();
        }}
        style={{
          flexDirection: 'row',
          alignItems: 'flex-start',
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 7,
          borderRadius: 8,
          backgroundColor: selected ? theme.colors.surface2 : 'transparent',
        }}
      >
        <View style={{ width: 16, height: 18, alignItems: 'center', justifyContent: 'center', marginTop: 1 }}>
          {effectiveRunning ? (
            <ActivityIndicator size="small" color={theme.colors.accent} />
          ) : (
            <View
              style={{
                width: 8,
                height: 8,
                borderRadius: 4,
                backgroundColor: statusDotColor(workspace, theme),
              }}
            />
          )}
        </View>
        <View style={{ flex: 1, gap: 2 }}>
          <Text
            numberOfLines={1}
            style={{
              fontSize: 13,
              fontWeight: selected ? '600' : '500',
              color: theme.colors.foreground,
            }}
          >
            {title}
          </Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
            <Text numberOfLines={1} style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
              {workspace.projectDisplayName}
            </Text>
            {runningChildren > 0 && (
              <View
                accessibilityLabel={`${runningChildren} 个子会话运行中`}
                style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}
              >
                <Icon name="Bot" size={11} color={theme.colors.accent} />
                <Text style={{ fontSize: 11, fontWeight: '600', color: theme.colors.accent }}>
                  {runningChildren}
                </Text>
              </View>
            )}
            {heartbeats > 0 && (
              <View
                accessibilityLabel={`${heartbeats} 个活跃心跳`}
                style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}
              >
                <Icon name="HeartPulse" size={11} color={theme.colors.foregroundMuted} />
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                  {heartbeats}
                </Text>
              </View>
            )}
            {backgroundRunning > 0 ? (
              <View
                accessibilityLabel={`${backgroundRunning} 个后台任务运行中`}
                style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}
              >
                <Icon name="Layers" size={11} color={theme.colors.accent} />
                <Text style={{ fontSize: 11, fontWeight: '600', color: theme.colors.accent }}>
                  {backgroundRunning}
                </Text>
              </View>
            ) : backgroundTotal > 0 ? (
              <View
                accessibilityLabel={`${backgroundTotal} 个后台任务`}
                style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}
              >
                <Icon name="Layers" size={11} color={theme.colors.foregroundMuted} />
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                  {backgroundTotal}
                </Text>
              </View>
            ) : null}
            {workspace.labels.map(label => (
              <Text
                key={label}
                style={{
                  fontSize: 10,
                  color: label === '幕僚长' ? theme.colors.accent : theme.colors.foregroundMuted,
                  backgroundColor: theme.colors.surface1,
                  paddingHorizontal: 5,
                  paddingVertical: 1,
                  borderRadius: 4,
                }}
              >
                {label}
              </Text>
            ))}
          </View>
        </View>
      </Pressable>
    );
  }

  function OrderedSidebarView(props: PluginSidebarViewProps) {
    const pinnedRefs = useWorkspaces({
      where: workspace => workspace.pinnedAt !== null && !workspace.background && !workspace.archivingAt,
      orderBy: comparePinnedSnapshots,
    });
    const runningRefs = useWorkspaces({
      where: workspace =>
        workspace.pinnedAt === null &&
        !workspace.background &&
        !workspace.archivingAt &&
        workspace.indicator === 'running',
      orderBy: ['lastPromptAt', 'desc'],
    });
    const otherRefs = useWorkspaces({
      where: workspace =>
        workspace.pinnedAt === null &&
        !workspace.background &&
        !workspace.archivingAt &&
        workspace.indicator !== 'running',
      orderBy: ['lastPromptAt', 'desc'],
    });

    const renderSection = (heading: string, refs: readonly WorkspaceRef[]) => {
      if (refs.length === 0) return null;
      return (
        <View style={{ gap: 2, marginBottom: 10 }}>
          <Text
            style={{
              fontSize: 11,
              fontWeight: '600',
              color: props.theme.colors.foregroundMuted,
              paddingHorizontal: 10,
              paddingVertical: 4,
            }}
          >
            {heading} ({refs.length})
          </Text>
          {refs.map(workspaceRef => (
            <OrderedWorkspaceRow key={workspaceRef.key} {...props} workspaceRef={workspaceRef} />
          ))}
        </View>
      );
    };

    return (
      <ScrollView
        style={{ flex: 1, backgroundColor: props.theme.colors.surface0 }}
        contentContainerStyle={{ paddingHorizontal: 6, paddingVertical: 8 }}
      >
        {renderSection('已置顶', pinnedRefs)}
        {renderSection('运行中', runningRefs)}
        {renderSection('其他工作区', otherRefs)}
        {pinnedRefs.length === 0 && runningRefs.length === 0 && otherRefs.length === 0 && (
          <Text style={{ fontSize: 12, color: props.theme.colors.foregroundMuted, padding: 12 }}>
            暂无活动工作区
          </Text>
        )}
      </ScrollView>
    );
  }

  return client.addSidebarView({
    id: 'dsh-ordered',
    title: '开发自动化视图',
    description: '置顶按幕僚长、周期任务与阶段排序，有运行中子会话时显示动效',
    Component: OrderedSidebarView,
  });
}
