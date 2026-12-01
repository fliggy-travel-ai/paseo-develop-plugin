import { useMemo } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import type { TicketNode } from '../../shared/task-overview.ts';
import { usePanel } from './context.ts';
import { secondaryLoopLabel, sessionStateColor, tint, toneColor, type Colors } from './format.ts';
import { layoutGraph, NODE_H, NODE_W, type EdgePath } from './layout.ts';
import { Bar, FONT, muted, StatusChip } from './parts.tsx';

/** 拓扑图、没有依赖的任务网格和列表视图。界面只按视图里的分层和顺序排布，不做推导。 */

function nodeLabel(node: TicketNode): string {
  const percent = node.progress && node.progress.total > 0 ? Math.round((node.progress.done / node.progress.total) * 100) : null;
  return percent !== null && node.status !== 'done' && node.status !== 'todo' ? `${node.label} · 实现 ${percent}%` : node.label;
}

function pendingDeps(node: TicketNode, tickets: ReadonlyMap<string, TicketNode>): number {
  return node.dependsOn.filter(key => tickets.get(key)?.status !== 'done').length;
}

function needsYou(node: TicketNode): boolean {
  return node.problem === 'need-you' || node.problem === 'waiting-you';
}

function nodeColors(c: Colors, node: TicketNode, selected: boolean) {
  const color = toneColor(c, node.tone);
  const background = node.tone === 'danger' ? tint(c.statusDanger, 0.12, c.surface1)
    : node.tone === 'warn' ? tint(c.statusWarning, 0.1, c.surface1)
      : node.tone === 'todo' ? c.surface0 : c.surface1;
  const border = selected ? c.foreground : node.gold ? c.statusWarning : node.tone === 'danger' ? c.statusDanger : node.tone === 'todo' ? c.foregroundMuted : c.border;
  return { color, background, border, width: selected || node.gold ? 2 : 1, dashed: node.tone === 'todo' && !selected };
}

function SessionDots({ node }: { node: TicketNode }) {
  const { c, cards } = usePanel();
  const shown = node.sessions.slice(0, 3);
  if (!shown.length) return null;
  return (
    <View style={{ flexDirection: 'row', gap: 3, flexShrink: 0 }}>
      {shown.map(id => {
        const card = cards.get(id);
        const color = card ? sessionStateColor(c, card.state) : c.foregroundMuted;
        return <View key={id} style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: color, opacity: card?.lifecycle === 'active' ? 0.95 : 0.35 }} />;
      })}
    </View>
  );
}

function WaitedBadge({ count, right }: { count: number; right: number }) {
  const { c } = usePanel();
  return (
    <View style={{ position: 'absolute', top: -10, right, borderRadius: 3, borderWidth: 1, borderColor: c.statusWarning, backgroundColor: c.surface0, paddingHorizontal: 4, paddingVertical: 1 }}>
      {/* 文字短一些，避开从节点顶边中点进来的依赖边。 */}
      <Text numberOfLines={1} accessibilityLabel={`${count} 个任务在等它`} style={{ color: c.statusWarning, fontSize: 9.5, lineHeight: 12, fontWeight: '700' }}>{count} 项等它</Text>
    </View>
  );
}

function GraphNode({ node, x, y }: { node: TicketNode; x: number; y: number }) {
  const { c, tickets, selected, select } = usePanel();
  const isSelected = node.key === selected;
  const look = nodeColors(c, node, isSelected);
  const alert = needsYou(node);
  const waitingNames = node.waitingOn.map(key => tickets.get(key)?.title ?? key);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${node.title}，${node.label}`}
      accessibilityState={{ selected: isSelected }}
      onPress={() => select(node.key)}
      style={{ position: 'absolute', left: x, top: y, width: NODE_W, height: NODE_H }}
    >
      <View
        style={{
          flex: 1,
          borderRadius: 6,
          borderWidth: look.width,
          borderStyle: look.dashed ? 'dashed' : 'solid',
          borderColor: look.border,
          backgroundColor: look.background,
          paddingLeft: 9,
          paddingRight: 7,
          paddingVertical: 6,
          justifyContent: 'space-between',
          overflow: 'hidden',
        }}
      >
        {node.tone !== 'todo' ? <View style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: 3, backgroundColor: look.color }} /> : null}
        <Text numberOfLines={1} style={{ color: node.tone === 'todo' ? c.foregroundMuted : c.foreground, fontSize: 12, fontWeight: '600' }}>{node.title}</Text>
        <Text numberOfLines={1} style={{ color: look.color, fontSize: FONT.tiny, fontWeight: '700' }}>{nodeLabel(node)}</Text>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, height: 12 }}>
          {node.status === 'waiting' && waitingNames.length ? (
            <Text numberOfLines={1} style={[muted(c, 10), { flex: 1 }]}>等 {waitingNames.join('、')}</Text>
          ) : node.status === 'todo' ? (
            <Text numberOfLines={1} style={[muted(c, 10), { flex: 1 }]}>{node.dependsOn.length ? `等依赖 ${pendingDeps(node, tickets)} 项` : '等主会话派发'}</Text>
          ) : node.progress && node.progress.total > 0 ? (
            <Bar ratio={node.progress.done / node.progress.total} color={look.color} height={3} />
          ) : (
            <View style={{ flex: 1 }} />
          )}
          <SessionDots node={node} />
        </View>
      </View>
      {node.waitedBy.length ? <WaitedBadge count={node.waitedBy.length} right={alert ? 12 : -4} /> : null}
      {alert ? (
        <View style={{ position: 'absolute', top: -6, right: -6, width: 14, height: 14, borderRadius: 7, borderWidth: 2, borderColor: c.surface0, backgroundColor: look.color, alignItems: 'center', justifyContent: 'center' }}>
          <Text style={{ color: c.surface0, fontSize: 9, fontWeight: '800', lineHeight: 10 }}>!</Text>
        </View>
      ) : null}
    </Pressable>
  );
}

function Edge({ edge, color, thick }: { edge: EdgePath; color: string; thick: number }) {
  const wait = edge.kind === 'wait';
  return (
    <>
      {edge.segments.map((segment, index) => {
        const horizontal = segment.dir === 'h';
        if (wait) {
          // 虚线：用压扁的虚线边框画。
          return (
            <View
              key={index}
              style={{
                position: 'absolute',
                left: horizontal ? segment.x : segment.x - 0.5,
                top: horizontal ? segment.y - 0.5 : segment.y,
                width: horizontal ? segment.length : 0,
                height: horizontal ? 0 : segment.length,
                borderWidth: 0.75,
                borderStyle: 'dashed',
                borderColor: color,
              }}
            />
          );
        }
        return (
          <View
            key={index}
            style={{
              position: 'absolute',
              left: horizontal ? segment.x : segment.x - thick / 2,
              top: horizontal ? segment.y - thick / 2 : segment.y,
              width: horizontal ? segment.length + thick / 2 : thick,
              height: horizontal ? thick : segment.length + thick / 2,
              backgroundColor: color,
            }}
          />
        );
      })}
      <View
        style={{
          position: 'absolute',
          left: edge.arrow.x - 4,
          top: edge.arrow.y - 6,
          width: 0,
          height: 0,
          borderLeftWidth: 4,
          borderRightWidth: 4,
          borderTopWidth: 6,
          borderLeftColor: 'transparent',
          borderRightColor: 'transparent',
          borderTopColor: color,
        }}
      />
    </>
  );
}

export function TopologyGraph({ width }: { width: number }) {
  const { c, view, tickets, selected } = usePanel();
  const layout = useMemo(() => layoutGraph(view.graph, width), [view.graph, width]);
  if (!layout.nodes.size) return null;
  const highlight = (edge: EdgePath) => edge.from === selected || edge.to === selected;
  const ordered = [...layout.edges].sort((a, b) => Number(highlight(a)) - Number(highlight(b)));
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator style={{ borderWidth: 1, borderColor: c.border, borderRadius: 8, backgroundColor: c.surface0 }}>
      <View style={{ width: layout.width, height: layout.height }}>
        {ordered.map((edge, index) => {
          const upstreamDone = tickets.get(edge.from)?.status === 'done';
          const color = edge.kind === 'wait' ? c.statusWarning : highlight(edge) ? c.foreground : upstreamDone ? c.foregroundMuted : tint(c.foregroundMuted, 0.55, c.border);
          return <Edge key={`${edge.kind}-${edge.from}-${edge.to}-${index}`} edge={edge} color={color} thick={highlight(edge) ? 2 : 1.4} />;
        })}
        {[...layout.nodes.values()].map(box => {
          const node = tickets.get(box.key);
          return node ? <GraphNode key={box.key} node={node} x={box.x} y={box.y} /> : null;
        })}
      </View>
    </ScrollView>
  );
}

export function FreeGrid({ columns }: { columns: 1 | 2 }) {
  const { c, view, tickets, selected, select } = usePanel();
  const nodes = view.graph.free.map(key => tickets.get(key)).filter((node): node is TicketNode => Boolean(node));
  if (!nodes.length) return null;
  return (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 8 }}>
        <Text style={muted(c)}>没有依赖的任务</Text>
        <Text numberOfLines={1} style={[muted(c, FONT.tiny), { flexShrink: 1 }]}>按卡点、进行中、等待、未开始、完成排序</Text>
      </View>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        {nodes.map(node => {
          const isSelected = node.key === selected;
          const look = nodeColors(c, node, isSelected);
          const lineTone = node.lineTone ?? 'run';
          const borderColor = isSelected ? c.foreground : lineTone === 'danger' ? c.statusDanger : lineTone === 'warn' || node.gold ? c.statusWarning : look.border;
          return (
            <Pressable
              key={node.key}
              accessibilityRole="button"
              accessibilityLabel={`${node.title}，${node.label}`}
              accessibilityState={{ selected: isSelected }}
              onPress={() => select(node.key)}
              style={{
                width: columns === 2 ? '48.5%' : '100%',
                flexGrow: 1,
                borderRadius: 7,
                borderWidth: isSelected || node.gold ? 2 : 1,
                borderStyle: look.dashed ? 'dashed' : 'solid',
                borderColor,
                backgroundColor: look.background,
                padding: 8,
                gap: 4,
              }}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <Text numberOfLines={1} style={{ flex: 1, color: c.foreground, fontSize: 12, fontWeight: '600' }}>{node.title}</Text>
                <StatusChip label={node.label} tone={node.tone} />
              </View>
              {/* 次要标记单独一行，不挤掉任务名。 */}
              {secondaryLoopLabel(node) ? (
                <View style={{ flexDirection: 'row' }}>
                  <StatusChip label={secondaryLoopLabel(node)!} tone={node.loop?.level === 'looping' ? 'danger' : 'warn'} />
                </View>
              ) : null}
              {node.line ? <Text numberOfLines={3} style={{ color: toneColor(c, lineTone), fontSize: FONT.small }}>{node.line}</Text> : null}
              {node.progress && node.progress.total > 0 ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <Bar ratio={node.progress.done / node.progress.total} color={look.color} height={3} />
                  <Text style={muted(c, FONT.tiny)}>工作项 {node.progress.done}/{node.progress.total}</Text>
                </View>
              ) : null}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function ListRow({ node }: { node: TicketNode }) {
  const { c, tickets, selected, select } = usePanel();
  const isSelected = node.key === selected;
  const deps = node.dependsOn.map(key => {
    const dep = tickets.get(key);
    return dep ? `${dep.title}${dep.status === 'done' ? ' ✓' : ''}` : key;
  });
  const meta = [
    deps.length ? `依赖 ${deps.join('、')}` : null,
    node.progress && node.progress.total > 0 ? `工作项 ${node.progress.done}/${node.progress.total}` : null,
    node.sessions.length ? `${node.sessions.length} 个会话` : '还没有会话',
  ].filter(Boolean).join(' · ');
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${node.title}，${node.label}`}
      accessibilityState={{ selected: isSelected }}
      onPress={() => select(node.key)}
      style={{
        borderRadius: 6,
        borderWidth: 1,
        borderColor: isSelected ? c.foreground : node.gold ? c.statusWarning : c.border,
        borderLeftWidth: 3,
        borderLeftColor: toneColor(c, node.tone),
        backgroundColor: isSelected ? c.surface2 : c.surface1,
        paddingHorizontal: 9,
        paddingVertical: 7,
        gap: 3,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <Text numberOfLines={1} style={{ flex: 1, color: c.foreground, fontSize: FONT.body, fontWeight: '600' }}>{node.title}</Text>
        {node.waitedBy.length ? <Text style={{ color: c.statusWarning, fontSize: FONT.tiny, fontWeight: '700' }}>{node.waitedBy.length} 个任务在等它</Text> : null}
        <StatusChip label={node.label} tone={node.tone} />
        {secondaryLoopLabel(node) ? <StatusChip label={secondaryLoopLabel(node)!} tone={node.loop?.level === 'looping' ? 'danger' : 'warn'} /> : null}
      </View>
      {node.line ? <Text numberOfLines={2} style={{ color: toneColor(c, node.lineTone ?? 'run'), fontSize: FONT.small }}>{node.line}</Text> : null}
      <Text numberOfLines={2} style={muted(c, FONT.tiny)}>{meta}</Text>
    </Pressable>
  );
}

function GroupHeader({ title, note }: { title: string; note: string }) {
  const { c } = usePanel();
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 4 }}>
      <Text style={{ color: c.foreground, fontSize: FONT.small, fontWeight: '600' }}>{title}</Text>
      <Text style={muted(c, FONT.tiny)}>{note}</Text>
    </View>
  );
}

export function ListView() {
  const { view, tickets } = usePanel();
  const pick = (keys: readonly string[]) => keys.map(key => tickets.get(key)).filter((node): node is TicketNode => Boolean(node));
  return (
    <View style={{ gap: 6 }}>
      {view.graph.layers.map((layer, index) => {
        const nodes = pick(layer);
        if (!nodes.length) return null;
        return (
          <View key={index} style={{ gap: 6 }}>
            <GroupHeader title={`第 ${index + 1} 批`} note={nodes.length > 1 ? `可并行 ${nodes.length} 项` : '1 项'} />
            {nodes.map(node => <ListRow key={node.key} node={node} />)}
          </View>
        );
      })}
      {view.graph.free.length ? (
        <View style={{ gap: 6 }}>
          <GroupHeader title="没有依赖的任务" note={`${pick(view.graph.free).length} 项`} />
          {pick(view.graph.free).map(node => <ListRow key={node.key} node={node} />)}
        </View>
      ) : null}
    </View>
  );
}
