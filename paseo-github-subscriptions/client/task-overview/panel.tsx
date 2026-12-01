import type { PluginWorkspacePanelProps } from '@getpaseo/plugin/client';
import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Linking, Pressable, ScrollView, Text, View } from 'react-native';
import {
  ACCEPTANCE_RESULT_LABELS,
  HANDOFF_KIND_LABELS,
  REPO_PHASE_LABELS,
  TICKET_STATUS_LABELS,
  type AttentionItem,
  type TaskOverviewView,
  type TicketNode,
  type TicketStatus,
} from '../../shared/task-overview.ts';
import { PanelContext, usePanel, type PanelContextValue } from './context.ts';
import { ago, clock, HOST_STATE_LABELS, openHttpsUrl, PHASE_STATUS_LABELS, PR_CHECK_LABELS, PR_STATE_LABELS, secondaryLoopLabel, tint, toneColor, type Colors } from './format.ts';
import { FreeGrid, ListView, TopologyGraph } from './graph.tsx';
import { defaultViewMode } from './layout.ts';
import { Bar, Box, Dot, FONT, Hint, LinkText, muted, Ring, SessionCardView, SmallButton, StatusChip } from './parts.tsx';
import type { TaskOverviewStore } from './store.ts';

/** 右侧栏「任务概览」面板。只渲染服务端给的视图 `TaskOverviewView`。 */

type Mode = 'graph' | 'list';
/** 第一次测量宽度之前按这个宽度排版。 */
const DEFAULT_WIDTH = 400;
interface TabState {
  mode?: Mode;
  selected?: string;
}

function readTabState(value: unknown): TabState {
  if (!value || typeof value !== 'object') return {};
  const raw = value as Record<string, unknown>;
  return {
    ...(raw.mode === 'graph' || raw.mode === 'list' ? { mode: raw.mode } : {}),
    ...(typeof raw.selected === 'string' ? { selected: raw.selected } : {}),
  };
}

/** 默认选中的任务：先卡点，再进行中，最后第一个。 */
export function defaultSelection(view: TaskOverviewView): string | null {
  const fromAttention = view.attention.items.find(item => item.ticket && view.tickets.some(node => node.key === item.ticket))?.ticket;
  if (fromAttention) return fromAttention;
  const active = view.tickets.find(node => ['doing', 'verifying', 'reviewing'].includes(node.status));
  return active?.key ?? view.tickets[0]?.key ?? null;
}

const COUNT_ORDER: TicketStatus[] = ['doing', 'verifying', 'reviewing', 'waiting', 'blocked', 'done', 'todo'];
const COUNT_TONE: Record<TicketStatus, 'accent' | 'wait' | 'danger' | 'done' | 'todo'> = {
  doing: 'accent', verifying: 'accent', reviewing: 'accent', waiting: 'wait', blocked: 'danger', done: 'done', todo: 'todo',
};
const ATTENTION_TONE: Record<AttentionItem['kind'], 'danger' | 'warn'> = { 'need-you': 'danger', 'waiting-you': 'warn', looping: 'danger', suspect: 'warn' };

function EmptyState({ c, title, detail }: { c: Colors; title: string; detail?: string | null }) {
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 8, backgroundColor: c.surface0 }}>
      <Text style={{ color: c.foreground, fontSize: FONT.title, fontWeight: '600', textAlign: 'center' }}>{title}</Text>
      {detail ? <Text style={[muted(c, FONT.body), { textAlign: 'center' }]}>{detail}</Text> : null}
    </View>
  );
}

function Header() {
  const { c, view, now } = usePanel();
  const need = view.need!;
  const p = view.progress;
  return (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: 'row', gap: 12, alignItems: 'center' }}>
        <Ring percent={p.percent} />
        <View style={{ flex: 1, gap: 2, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 16, fontWeight: '700' }}>{need.title}</Text>
          {need.summary ? <Text numberOfLines={1} style={muted(c, FONT.small)}>{need.summary}</Text> : null}
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 4 }}>
            <LinkText label="需求单" url={need.specUrl} />
            {need.specUrl && need.ledgerUrl ? <Text style={muted(c)}>·</Text> : null}
            <LinkText label="交付记录" url={need.ledgerUrl} />
            {need.specUrl || need.ledgerUrl ? <Text style={muted(c)}>·</Text> : null}
            <Text style={{ color: c.foreground, fontSize: FONT.small }}>
              完成 <Text style={{ fontWeight: '700' }}>{p.doneTickets}</Text> / 共 {p.totalTickets} 项任务
              {p.percent !== null ? <Text> · 实现 <Text style={{ fontWeight: '700' }}>{p.percent}%</Text></Text> : null}
            </Text>
          </View>
        </View>
      </View>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <Text style={muted(c, FONT.tiny)}>采集于 {ago(view.collectedAt, now)}{view.partial ? ' · 部分数据' : ''}</Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {view.hosts.map(host => {
            const color = host.state === 'ok' ? c.statusSuccess : host.state === 'offline' ? c.statusDanger : c.statusWarning;
            return (
              <View key={host.hostId} style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }} accessibilityLabel={`${host.name}：${HOST_STATE_LABELS[host.state]}${host.error ? `，${host.error}` : ''}`}>
                <Dot color={color} size={7} />
                <Text style={muted(c, FONT.tiny)}>{host.name}{host.state === 'ok' ? '' : `（${HOST_STATE_LABELS[host.state]}）`}</Text>
              </View>
            );
          })}
        </View>
      </View>
    </View>
  );
}

/** 11 段阶段条：主流程 10 段加“暂停”。每段文字单行，栏太窄时横向滚动，不挤成两行。 */
function StageBar() {
  const { c, view } = usePanel();
  const stages = view.stages;
  const segments = [...stages.items, { stage: '暂停' as const, state: stages.paused ? 'active' as const : 'pending' as const, rework: 0 }];
  const color = (state: 'done' | 'active' | 'pending', paused: boolean) => state === 'done' ? c.statusSuccess : state === 'active' ? (paused ? c.statusWarning : c.accent) : c.surface2;
  return (
    <View style={{ gap: 5 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <Text style={muted(c)}>阶段</Text>
        <Text style={{ color: stages.paused ? c.statusWarning : c.foreground, fontSize: FONT.small, fontWeight: '600' }}>
          {stages.current ?? '未知'}
        </Text>
        {stages.problem ? <Text numberOfLines={1} style={[muted(c, FONT.tiny), { flex: 1 }]}>{stages.problem}</Text> : null}
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 3, flexGrow: 1 }}>
        {segments.map(item => {
          const paused = item.stage === '暂停';
          const fill = color(item.state, paused);
          return (
            <View key={item.stage} style={{ flexGrow: 1, minWidth: 30, gap: 3 }} accessibilityLabel={`${item.stage}：${item.state === 'done' ? '已完成' : item.state === 'active' ? '进行中' : '未开始'}`}>
              <View style={{ height: 4, borderRadius: 2, backgroundColor: fill }} />
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2, paddingHorizontal: 1 }}>
                <Text numberOfLines={1} style={{ color: item.state === 'active' ? fill : item.state === 'done' ? c.foreground : c.foregroundMuted, fontSize: 10, fontWeight: item.state === 'active' ? '700' : '400' }}>
                  {item.stage}
                </Text>
                {item.rework ? <Text style={{ color: c.statusWarning, fontSize: 9.5, fontWeight: '700' }}>↺{item.rework}</Text> : null}
              </View>
            </View>
          );
        })}
      </ScrollView>
      {stages.repos.map(repo => (
        <View key={repo.repo} style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 8 }}>
          <Text numberOfLines={1} style={[muted(c, FONT.tiny), { maxWidth: 140 }]}>{repo.repo}</Text>
          {repo.phases.map(phase => (
            <Text key={phase.phase} style={{ color: phase.status === 'done' ? c.statusSuccess : phase.status === 'active' ? c.accent : phase.status === 'blocked' ? c.statusDanger : c.foregroundMuted, fontSize: FONT.tiny }}>
              {REPO_PHASE_LABELS[phase.phase]} {PHASE_STATUS_LABELS[phase.status]}
            </Text>
          ))}
        </View>
      ))}
    </View>
  );
}

function Counts() {
  const { c, view } = usePanel();
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
      {COUNT_ORDER.filter(status => (view.counts[status] ?? 0) > 0).map(status => {
        const tone = COUNT_TONE[status];
        const color = toneColor(c, tone);
        const dashed = tone === 'todo' || tone === 'wait';
        return (
          <View
            key={status}
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 5,
              borderRadius: 999,
              borderWidth: 1,
              borderStyle: dashed ? 'dashed' : 'solid',
              borderColor: status === 'blocked' ? c.statusDanger : c.border,
              backgroundColor: status === 'blocked' ? tint(c.statusDanger, 0.12, c.surface1) : c.surface1,
              paddingHorizontal: 8,
              paddingVertical: 2,
            }}
          >
            <Dot color={color} size={7} dashed={dashed} />
            <Text style={{ color: c.foreground, fontSize: FONT.small }}>
              {TICKET_STATUS_LABELS[status]} <Text style={{ fontWeight: '700' }}>{view.counts[status]}</Text>
            </Text>
          </View>
        );
      })}
    </View>
  );
}

function Attention() {
  const { c, view, select } = usePanel();
  const items = view.attention.items;
  if (!items.length) return null;
  return (
    <View style={{ gap: 4 }}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 8 }}>
        <Text style={muted(c)}>卡点 {items.length} 项</Text>
        <Text numberOfLines={1} style={[muted(c, FONT.tiny), { flexShrink: 1 }]}>等主会话、等合并、等依赖、等评审、等接手不计入</Text>
      </View>
      {items.map(item => {
        const color = toneColor(c, ATTENTION_TONE[item.kind]);
        const content = (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', columnGap: 8, borderLeftWidth: 3, borderLeftColor: color, backgroundColor: tint(color, 0.08, c.surface1), borderRadius: 4, paddingHorizontal: 8, paddingVertical: 5 }}>
            {item.ticketTitle ? <Text style={{ color: c.foreground, fontSize: FONT.small, fontWeight: '700' }}>{item.ticketTitle}</Text> : null}
            <Text style={{ color, fontSize: FONT.small, flexShrink: 1 }}>{item.text}</Text>
          </View>
        );
        return item.ticket ? (
          <Pressable key={item.key} accessibilityRole="button" accessibilityLabel={item.text} onPress={() => select(item.ticket!)}>{content}</Pressable>
        ) : <View key={item.key}>{content}</View>;
      })}
    </View>
  );
}

function Toolbar({ mode, setMode }: { mode: Mode; setMode(mode: Mode): void }) {
  const { c } = usePanel();
  return (
    <View style={{ flexDirection: 'row', alignSelf: 'flex-start', backgroundColor: c.surface2, borderRadius: 6, padding: 2, borderWidth: 1, borderColor: c.border }} accessibilityRole="tablist">
      {(['graph', 'list'] as const).map(value => (
        <Pressable
          key={value}
          accessibilityRole="tab"
          accessibilityState={{ selected: mode === value }}
          onPress={() => setMode(value)}
          style={{ paddingHorizontal: 12, paddingVertical: 4, borderRadius: 5, backgroundColor: mode === value ? c.surface0 : 'transparent' }}
        >
          <Text style={{ color: mode === value ? c.foreground : c.foregroundMuted, fontSize: FONT.small }}>{value === 'graph' ? '拓扑图' : '列表'}</Text>
        </Pressable>
      ))}
    </View>
  );
}

function KeyValue({ label, children }: { label: string; children: ReactNode }) {
  const { c } = usePanel();
  return (
    <View style={{ flexDirection: 'row', gap: 8, alignItems: 'flex-start' }}>
      <Text style={[muted(c), { width: 56 }]}>{label}</Text>
      <View style={{ flex: 1, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>{children}</View>
    </View>
  );
}

function TicketChips({ keys, empty }: { keys: readonly string[]; empty: string }) {
  const { c, tickets, select } = usePanel();
  if (!keys.length) return <Text style={muted(c)}>{empty}</Text>;
  return (
    <>
      {keys.map(key => {
        const node = tickets.get(key);
        if (!node) return <Text key={key} style={muted(c)}>{key}</Text>;
        return (
          <Pressable key={key} accessibilityRole="button" accessibilityLabel={node.title} onPress={() => select(key)} style={{ flexDirection: 'row', alignItems: 'center', gap: 4, borderRadius: 4, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface2, paddingHorizontal: 6, paddingVertical: 2 }}>
            <Text style={{ color: c.foreground, fontSize: FONT.small }}>{node.title}</Text>
            <Text style={{ color: node.status === 'done' ? c.statusSuccess : toneColor(c, node.tone), fontSize: FONT.tiny }}>{node.status === 'done' ? '✓' : `· ${node.label}`}</Text>
          </Pressable>
        );
      })}
    </>
  );
}

function SectionTitle({ title, note }: { title: string; note?: string }) {
  const { c } = usePanel();
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 4, paddingTop: 6, borderTopWidth: 1, borderTopColor: c.border }}>
      <Text style={{ color: c.foreground, fontSize: FONT.small, fontWeight: '600' }}>{title}</Text>
      {note ? <Text style={muted(c, FONT.tiny)}>{note}</Text> : null}
    </View>
  );
}

function TicketDetail({ node }: { node: TicketNode }) {
  const { c, cards } = usePanel();
  const progress = node.progress && node.progress.total > 0 ? node.progress : null;
  const lastRound = node.acceptance.at(-1) ?? null;
  const lastReturned = [...node.acceptance].reverse().find(round => round.result === 'returned') ?? null;
  const evidence = lastRound?.evidence ?? [];
  const sessionIds = node.sessions.filter(id => cards.has(id));
  return (
    <View style={{ borderWidth: 1, borderColor: c.border, borderRadius: 8, backgroundColor: c.surface1 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 10, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: c.border }}>
        <Text numberOfLines={1} style={{ flex: 1, color: c.foreground, fontSize: FONT.title, fontWeight: '700' }}>{node.title}</Text>
        <StatusChip label={node.label} tone={node.tone} />
        {secondaryLoopLabel(node) ? <StatusChip label={secondaryLoopLabel(node)!} tone={node.loop?.level === 'looping' ? 'danger' : 'warn'} /> : null}
        <Text style={muted(c, FONT.tiny)}>任务详情</Text>
      </View>
      <View style={{ padding: 10, gap: 7 }}>
        {node.summary ? <Text style={{ color: c.foreground, fontSize: FONT.body }}>{node.summary}</Text> : null}
        {node.line ? <Text style={{ color: toneColor(c, node.lineTone ?? 'run'), fontSize: FONT.small, fontWeight: '700' }}>{node.line}</Text> : null}
        <View style={{ flexDirection: 'row', gap: 6, alignItems: 'flex-start' }}>
          <View style={{ borderRadius: 3, borderWidth: 1, borderColor: node.whySource === 'root' ? c.accent : c.border, paddingHorizontal: 4 }}>
            <Text style={{ color: node.whySource === 'root' ? c.accent : c.foregroundMuted, fontSize: 10 }}>{node.whySource === 'root' ? '主会话登记' : '插件推导'}</Text>
          </View>
          <Text style={[muted(c), { flex: 1 }]}>{node.why}</Text>
        </View>
        {progress ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Text style={[muted(c), { width: 56 }]}>实现进度</Text>
            <Bar ratio={progress.done / progress.total} color={toneColor(c, node.tone)} height={5} />
            <Text style={{ color: c.foreground, fontSize: FONT.small, fontWeight: '700' }}>{Math.round((progress.done / progress.total) * 100)}%</Text>
            <Text style={muted(c, FONT.tiny)}>{progress.done}/{progress.total} 工作项</Text>
          </View>
        ) : null}
        <KeyValue label="依赖"><TicketChips keys={node.dependsOn} empty="没有依赖" /></KeyValue>
        <KeyValue label="解锁"><TicketChips keys={node.dependents} empty="没有后续任务" /></KeyValue>
        {node.waitingOn.length ? <KeyValue label="它在等"><TicketChips keys={node.waitingOn} empty="" /></KeyValue> : null}
        {node.waitedBy.length ? (
          <KeyValue label="在等它">
            <TicketChips keys={node.waitedBy} empty="" />
            <Text style={{ color: c.statusWarning, fontSize: FONT.tiny, fontWeight: '700' }}>{node.waitedBy.length} 个任务在等它</Text>
          </KeyValue>
        ) : null}
        <KeyValue label="合并请求">
          {node.pr ? (
            <Text style={{ color: node.pr.checks === 'failure' ? c.statusDanger : c.foreground, fontSize: FONT.small }}>
              {PR_STATE_LABELS[node.pr.state]} · {PR_CHECK_LABELS[node.pr.checks]}
            </Text>
          ) : node.prUrl ? <Text style={muted(c)}>状态还没读到</Text> : <Text style={muted(c)}>还没有合并请求</Text>}
          <LinkText label="打开" url={node.pr?.url ?? node.prUrl} />
        </KeyValue>
        {node.repo || node.issueUrl ? (
          <KeyValue label="工单">
            {node.repo ? <Text style={muted(c)}>{node.repo}</Text> : null}
            <LinkText label="打开工单" url={node.issueUrl} />
          </KeyValue>
        ) : null}
        {lastRound ? (
          <>
            <SectionTitle title="验收录屏" note="主会话登记" />
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <StatusChip
                label={ACCEPTANCE_RESULT_LABELS[lastRound.result]}
                tone={lastRound.result === 'passed' ? 'done' : lastRound.result === 'returned' || lastRound.result === 'interrupted' ? 'warn' : 'accent'}
              />
              <Text style={muted(c)}>第 {lastRound.round} 轮</Text>
              {evidence.map((url, index) => <LinkText key={url} label={`录屏 ${index + 1}`} url={url} />)}
            </View>
            {lastReturned?.reason ? <Text style={{ color: c.statusWarning, fontSize: FONT.small }}>最近一次退回：{lastReturned.reason}</Text> : null}
          </>
        ) : null}
        <SectionTitle title="负责的子会话" note={`${sessionIds.length} 个`} />
        {sessionIds.length ? sessionIds.map((id, index) => {
          // 相邻两张卡片之间有交接记录时，在中间写交接种类和说明。
          const previous = index > 0 ? sessionIds[index - 1]! : null;
          const handoff = previous ? node.handoffs.find(item => (item.from === previous && item.to === id) || (item.from === id && item.to === previous)) : undefined;
          return (
            <View key={id} style={{ gap: 6 }}>
              {handoff ? (
                <View style={{ flexDirection: 'row', gap: 6, paddingLeft: 10, borderLeftWidth: 2, borderLeftColor: c.border }}>
                  <Text style={{ color: c.foreground, fontSize: FONT.tiny, fontWeight: '700' }}>{HANDOFF_KIND_LABELS[handoff.kind]}</Text>
                  {handoff.note ? <Text style={[muted(c, FONT.tiny), { flex: 1 }]}>{handoff.note}</Text> : null}
                </View>
              ) : null}
              <SessionCardView card={cards.get(id)!} />
            </View>
          );
        }) : <Text style={muted(c)}>还没有子会话。前置任务完成后，由主会话派发。</Text>}
      </View>
    </View>
  );
}

function LinkRequest({ agentId }: { agentId: string }) {
  const { store, workspaceId } = usePanel();
  const [state, setState] = useState<{ busy: boolean; result: string | null; ok: boolean }>({ busy: false, result: null, ok: false });
  const press = () => {
    setState({ busy: true, result: null, ok: false });
    store.requestLink(workspaceId, agentId).then(
      result => setState({ busy: false, ok: result.sent, result: result.sent ? '已请主会话补关联' : `没有发送：${result.reason ?? '原因未知'}` }),
      error => setState({ busy: false, ok: false, result: `没有发送：${error instanceof Error ? error.message : String(error)}` }),
    );
  };
  return (
    <>
      {state.result ? <Hint tone={state.ok ? 'info' : 'danger'} text={state.result} /> : null}
      <SmallButton label={state.busy ? '发送中…' : '请主会话补关联'} tone="primary" disabled={state.busy || state.ok} onPress={press} />
    </>
  );
}

function Unlinked() {
  const { c, view, cards } = usePanel();
  const ids = view.unlinked.filter(id => cards.has(id));
  if (!ids.length) return null;
  return (
    <Box title="未关联任务的子会话" tone="warn" trailing={<Text style={{ color: c.statusWarning, fontSize: FONT.small, fontWeight: '700' }}>{ids.length}</Text>}>
      <Text style={{ color: c.statusWarning, fontSize: FONT.small }}>下面的子会话带有本需求标签，但没有关联到任务，进度不计入实现进度。</Text>
      {ids.map(id => <SessionCardView key={id} card={cards.get(id)!} extra={<LinkRequest agentId={id} />} />)}
    </Box>
  );
}

function Events() {
  const { c, view, now } = usePanel();
  return (
    <Box title="最近事件" defaultOpen={false} trailing={<Text numberOfLines={1} style={[muted(c, FONT.tiny), { flexShrink: 1 }]}>插件比较前后两次结果自动记录</Text>}>
      {view.events.length ? view.events.map(event => (
        <View key={event.id} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
          <Text style={[muted(c, FONT.tiny), { width: 72 }]}>{clock(event.at, now)}</Text>
          <View style={{ paddingTop: 4 }}><Dot color={toneColor(c, event.tone)} size={6} /></View>
          <Text style={{ flex: 1, color: c.foreground, fontSize: FONT.small }}>{event.text}</Text>
        </View>
      )) : <Text style={muted(c)}>还没有事件</Text>}
    </Box>
  );
}

function Legend() {
  const { c } = usePanel();
  const swatch = (label: string, style: object) => (
    <View key={label} style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
      <View style={[{ width: 12, height: 8, borderRadius: 2 }, style]} />
      <Text style={muted(c, FONT.tiny)}>{label}</Text>
    </View>
  );
  return (
    <View style={{ gap: 5, borderTopWidth: 1, borderTopColor: c.border, paddingTop: 8 }}>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', columnGap: 10, rowGap: 4 }}>
        {swatch('未开始', { borderWidth: 1, borderStyle: 'dashed', borderColor: c.foregroundMuted })}
        {swatch('进行中 / 验证中 / 评审中', { backgroundColor: c.accent })}
        {swatch('等待', { borderWidth: 1, borderStyle: 'dashed', borderColor: c.foregroundMuted, backgroundColor: c.surface2 })}
        {swatch('在等你', { backgroundColor: c.statusWarning })}
        {swatch('被阻塞', { backgroundColor: c.statusDanger })}
        {swatch('完成', { backgroundColor: c.statusSuccess })}
      </View>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', columnGap: 10, rowGap: 4 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
          <View style={{ width: 18, height: 1.5, backgroundColor: c.foregroundMuted }} />
          <Text style={muted(c, FONT.tiny)}>依赖</Text>
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
          <View style={{ width: 18, height: 0, borderWidth: 0.75, borderStyle: 'dashed', borderColor: c.statusWarning }} />
          <Text style={muted(c, FONT.tiny)}>等待</Text>
        </View>
        {swatch('2 个以上任务在等它', { borderWidth: 2, borderColor: c.statusWarning })}
      </View>
      <Text style={muted(c, FONT.tiny)}>任务和依赖由主会话登记；状态由插件按会话状态推导；工作项取自子会话待办清单；上下文取自 Paseo 用量。</Text>
    </View>
  );
}

function Overview({ mode, setMode, width }: { mode: Mode; setMode(mode: Mode): void; width: number }) {
  const { view, tickets, selected } = usePanel();
  const node = selected ? tickets.get(selected) ?? null : null;
  const inner = Math.max(0, width - 24);
  return (
    <View style={{ gap: 12 }}>
      <Header />
      <StageBar />
      <Counts />
      <Attention />
      {view.tickets.length ? (
        <>
          <Toolbar mode={mode} setMode={setMode} />
          {mode === 'graph' ? (
            <View style={{ gap: 10 }}>
              <TopologyGraph width={inner} />
              <FreeGrid columns={inner >= 340 ? 2 : 1} />
            </View>
          ) : <ListView />}
          {node ? <TicketDetail node={node} /> : null}
        </>
      ) : null}
      <Unlinked />
      <Events />
      <Legend />
    </View>
  );
}

export interface TaskOverviewBodyProps {
  view: TaskOverviewView;
  colors: Colors;
  compact: boolean;
  workspaceId: string;
  navigation: PluginWorkspacePanelProps['navigation'];
  /** 本客户端所在主机的 serverId。 */
  clientHostId?: string | null;
  store: Pick<TaskOverviewStore, 'requestLink'>;
  tabState: unknown;
  setTabState(state: TabState): void;
  /** 预览用：固定当前时间。 */
  now?: number;
  /** 预览用：固定宽度，跳过测量。 */
  width?: number;
}

/** 有视图时的面板内容。夹具预览直接渲染它。 */
export function TaskOverviewBody(props: TaskOverviewBodyProps) {
  const { view, colors: c } = props;
  const saved = readTabState(props.tabState);
  const [measured, setMeasured] = useState<number | null>(props.width ?? null);
  const [clockNow, setClockNow] = useState(() => props.now ?? Date.now());
  const [selectedLocal, setSelectedLocal] = useState<string | null>(saved.selected ?? null);
  const [modeLocal, setModeLocal] = useState<Mode | null>(saved.mode ?? null);
  useEffect(() => {
    if (props.now !== undefined) return;
    const timer = setInterval(() => setClockNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [props.now]);

  const tickets = useMemo(() => new Map(view.tickets.map(node => [node.key, node])), [view.tickets]);
  const cards = useMemo(() => new Map(view.sessions.map(card => [card.agentId, card])), [view.sessions]);
  const hostNames = useMemo(() => new Map(view.hosts.map(host => [host.hostId, host.name])), [view.hosts]);
  const selected = selectedLocal && tickets.has(selectedLocal) ? selectedLocal : defaultSelection(view);
  const mode = modeLocal ?? defaultViewMode({ compact: props.compact, width: measured, tickets: view.tickets.length });

  const value: PanelContextValue = {
    c,
    now: clockNow,
    compact: props.compact,
    view,
    workspaceId: props.workspaceId,
    tickets,
    cards,
    hostName: hostId => hostNames.get(hostId) ?? '未知主机',
    selected,
    select: key => {
      setSelectedLocal(key);
      props.setTabState({ ...(modeLocal ? { mode: modeLocal } : {}), selected: key });
    },
    navigation: props.navigation,
    store: props.store,
    clientHostId: props.clientHostId ?? null,
    openUrl: url => void openHttpsUrl(url, target => Linking.openURL(target).catch(() => {})),
  };
  const setMode = (next: Mode) => {
    setModeLocal(next);
    props.setTabState({ mode: next, ...(selectedLocal ? { selected: selectedLocal } : {}) });
  };
  return (
    <PanelContext.Provider value={value}>
      <ScrollView
        style={{ flex: 1, backgroundColor: c.surface0 }}
        contentContainerStyle={{ padding: 12, paddingBottom: 24 }}
        onLayout={event => props.width === undefined && setMeasured(Math.round(event.nativeEvent.layout.width))}
      >
        <Overview mode={mode} setMode={setMode} width={measured ?? DEFAULT_WIDTH} />
      </ScrollView>
    </PanelContext.Provider>
  );
}

export function createTaskOverviewPanel(store: TaskOverviewStore) {
  return function TaskOverviewPanel(props: PluginWorkspacePanelProps) {
    const c = props.theme.colors;
    const { workspaceId } = props;
    useEffect(() => store.retain(workspaceId), [workspaceId]);
    const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
    const entry = state.views.get(workspaceId) ?? null;
    const view = entry?.view ?? null;
    const knownNotMain = state.mains !== null && !state.mains.has(workspaceId);
    if (!view) {
      if (entry?.error) {
        return knownNotMain
          ? <EmptyState c={c} title="这个工作区没有主会话" />
          : <EmptyState c={c} title="读不到任务概览" detail={entry.error} />;
      }
      return <EmptyState c={c} title="正在读取任务概览…" />;
    }
    if (view.status === 'no-main') return <EmptyState c={c} title={view.message ?? '这个工作区没有主会话'} />;
    if (view.status === 'error') return <EmptyState c={c} title="任务概览出错" detail={view.message} />;
    if (view.status === 'not-registered' || !view.need) {
      return <EmptyState c={c} title="主会话还没有登记任务" detail={view.message ?? '主会话用任务概览工具登记任务和依赖后，这里显示进度。'} />;
    }
    return (
      <View style={{ flex: 1 }}>
        {entry?.error ? <View style={{ padding: 8, backgroundColor: c.surface1 }}><Text style={{ color: c.statusWarning, fontSize: FONT.small }}>更新中断，显示的是上次的数据：{entry.error}</Text></View> : null}
        <TaskOverviewBody
          view={view}
          colors={c}
          compact={props.layout.compact}
          workspaceId={workspaceId}
          navigation={props.navigation}
          clientHostId={props.host?.id ?? null}
          store={store}
          tabState={props.tab?.state}
          setTabState={next => props.tab?.setState({ ...next })}
        />
      </View>
    );
  };
}
