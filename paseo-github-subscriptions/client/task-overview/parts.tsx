import { useState, type ReactNode } from 'react';
import { Pressable, Text, View, type TextStyle, type ViewStyle } from 'react-native';
import { SESSION_STATE_LABELS, type SessionCard, type Tone } from '../../shared/task-overview.ts';
import { usePanel } from './context.ts';
import { isHttpsUrl } from '../../shared/task-overview.ts';
import { ago, contextUnknownText, openAgentPlan, sessionStateColor, tint, tokens, toneColor, type Colors, type LineTone } from './format.ts';

/** 任务概览的小部件：状态牌、进度条、进度环、折叠框、按钮、子会话卡片。 */

export const FONT = { tiny: 10.5, small: 11.5, body: 12.5, title: 14 } as const;

export function muted(c: Colors, size: number = FONT.small): TextStyle {
  return { color: c.foregroundMuted, fontSize: size };
}

export function StatusChip({ label, tone }: { label: string; tone: Tone | LineTone }) {
  const { c } = usePanel();
  const color = toneColor(c, tone);
  const dashed = tone === 'todo' || tone === 'wait';
  return (
    <View
      style={{
        borderRadius: 4,
        borderWidth: 1,
        borderStyle: dashed ? 'dashed' : 'solid',
        borderColor: dashed ? c.foregroundMuted : color,
        backgroundColor: dashed ? 'transparent' : tint(color, 0.14, c.surface2),
        paddingHorizontal: 6,
        paddingVertical: 1,
        flexShrink: 0,
      }}
    >
      <Text numberOfLines={1} style={{ color: dashed ? c.foregroundMuted : color, fontSize: FONT.tiny, fontWeight: '600' }}>{label}</Text>
    </View>
  );
}

export function Bar({ ratio, color, height = 4, marker }: { ratio: number; color: string; height?: number; marker?: { ratio: number; color: string } | null }) {
  const { c } = usePanel();
  const clamped = Math.max(0, Math.min(1, ratio));
  return (
    <View style={{ flex: 1, height, borderRadius: height / 2, backgroundColor: c.surface2, overflow: 'visible', minWidth: 30 }}>
      <View style={{ width: `${clamped * 100}%`, height, borderRadius: height / 2, backgroundColor: color }} />
      {marker && marker.ratio > 0 && marker.ratio < 1 ? (
        <View style={{ position: 'absolute', left: `${marker.ratio * 100}%`, top: -2, width: 2, height: height + 4, marginLeft: -1, backgroundColor: marker.color }} />
      ) : null}
    </View>
  );
}

/**
 * 进度环：只用 View。左右两个半边裁切区，各放一个旋转的半圆环。
 * 右半边显示 0–180 度，左半边显示 180–360 度。
 */
export function Ring({ percent, size = 56, thickness = 5 }: { percent: number | null; size?: number; thickness?: number }) {
  const { c } = usePanel();
  const angle = Math.max(0, Math.min(100, percent ?? 0)) * 3.6;
  const color = c.statusSuccess;
  const ring: ViewStyle = { position: 'absolute', top: 0, width: size, height: size, borderRadius: size / 2, borderWidth: thickness, borderColor: color };
  const half = size / 2;
  const arc = (side: 'left' | 'right', rotate: number) => (
    // 外层：裁切到一半；中层：围绕圆心旋转；内层：只留另一半圆环。
    <View style={{ position: 'absolute', top: 0, left: side === 'right' ? half : 0, width: half, height: size, overflow: 'hidden' }}>
      <View style={{ position: 'absolute', top: 0, left: side === 'right' ? -half : 0, width: size, height: size, transform: [{ rotate: `${rotate}deg` }] }}>
        <View style={{ position: 'absolute', top: 0, left: side === 'right' ? 0 : half, width: half, height: size, overflow: 'hidden' }}>
          <View style={[ring, { left: side === 'right' ? 0 : -half }]} />
        </View>
      </View>
    </View>
  );
  return (
    <View style={{ width: size, height: size, flexShrink: 0 }} accessibilityLabel={percent === null ? '实现进度未知' : `实现进度 ${percent}%`}>
      <View style={[ring, { left: 0, borderColor: c.surface2 }]} />
      {angle > 0 ? arc('right', Math.min(angle, 180)) : null}
      {angle > 180 ? arc('left', angle - 180) : null}
      <View style={{ position: 'absolute', top: 0, left: 0, width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
        <Text style={{ color: c.foreground, fontSize: 13, fontWeight: '700' }}>{percent === null ? '—' : `${percent}%`}</Text>
      </View>
    </View>
  );
}

export function SmallButton({ label, onPress, tone, disabled }: { label: string; onPress(): void; tone?: 'danger' | 'primary'; disabled?: boolean }) {
  const { c } = usePanel();
  const color = tone === 'danger' ? c.statusDanger : tone === 'primary' ? c.accent : c.border;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={{
        borderRadius: 5,
        borderWidth: 1,
        borderColor: color,
        backgroundColor: tone ? tint(color, 0.16, c.surface2) : c.surface2,
        paddingHorizontal: 8,
        paddingVertical: 3,
        opacity: disabled ? 0.5 : 1,
        flexShrink: 0,
      }}
    >
      <Text style={{ color: tone === 'danger' ? c.statusDanger : tone === 'primary' ? c.accent : c.foreground, fontSize: FONT.small }}>{label}</Text>
    </Pressable>
  );
}

export function LinkText({ label, url }: { label: string; url: string | null | undefined }) {
  const { c, openUrl } = usePanel();
  if (!isHttpsUrl(url)) return null;
  return (
    <Text accessibilityRole="link" onPress={() => openUrl(url)} style={{ color: c.accent, fontSize: FONT.small }}>
      {label}
    </Text>
  );
}

export function Box({ title, trailing, tone, defaultOpen = true, children }: { title: string; trailing?: ReactNode; tone?: 'warn'; defaultOpen?: boolean; children: ReactNode }) {
  const { c } = usePanel();
  const [open, setOpen] = useState(defaultOpen);
  const border = tone === 'warn' ? tint(c.statusWarning, 0.5, c.border) : c.border;
  return (
    <View style={{ borderWidth: 1, borderColor: border, borderRadius: 8, backgroundColor: tone === 'warn' ? tint(c.statusWarning, 0.06, c.surface1) : c.surface1 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={title}
        onPress={() => setOpen(value => !value)}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 10, paddingVertical: 8 }}
      >
        <Text style={{ color: c.foregroundMuted, fontSize: 10, width: 10 }}>{open ? '▾' : '▸'}</Text>
        <Text style={{ color: c.foreground, fontSize: FONT.body, fontWeight: '600' }}>{title}</Text>
        {trailing}
      </Pressable>
      {open ? <View style={{ paddingHorizontal: 10, paddingBottom: 10, gap: 8 }}>{children}</View> : null}
    </View>
  );
}

export function Hint({ tone, text, note, action }: { tone: 'danger' | 'warn' | 'info'; text: string; note?: string; action?: ReactNode }) {
  const { c } = usePanel();
  const color = tone === 'danger' ? c.statusDanger : tone === 'warn' ? c.statusWarning : c.accent;
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, borderRadius: 5, borderLeftWidth: 2, borderLeftColor: color, backgroundColor: tint(color, 0.1, c.surface2), paddingHorizontal: 8, paddingVertical: 5 }}>
      <Text style={{ flex: 1, color, fontSize: FONT.small }}>{text}</Text>
      {note ? <Text style={muted(c, FONT.tiny)}>{note}</Text> : null}
      {action}
    </View>
  );
}

export function Dot({ color, size = 8, dashed }: { color: string; size?: number; dashed?: boolean }) {
  return dashed
    ? <View style={{ width: size, height: size, borderRadius: size / 2, borderWidth: 1, borderStyle: 'dashed', borderColor: color }} />
    : <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color }} />;
}

function ContextLine({ card }: { card: SessionCard }) {
  const { c } = usePanel();
  const ctx = card.context;
  if (ctx.source === 'unknown' || ctx.usedTokens === undefined) {
    return (
      <View style={{ gap: 4 }}>
        <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
          <Text style={muted(c)}>上下文</Text>
          <Text style={[muted(c), { flex: 1 }]}>{contextUnknownText(ctx.unknownReason)}</Text>
        </View>
        {ctx.needsManualCheck ? <Hint tone="warn" text="运行已久且上下文未知：请主会话人工检查一次" /> : null}
      </View>
    );
  }
  const used = ctx.usedTokens;
  const scale = ctx.maxTokens ?? Math.max(1_000_000, used * 1.2);
  const near = ctx.level === 'near';
  const text = ctx.maxTokens ? `${tokens(used)} / ${tokens(ctx.maxTokens)} · ${Math.round((used / ctx.maxTokens) * 100)}%` : `${tokens(used)} · 按最近一次输入估算`;
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }} accessibilityLabel={`上下文 ${text}，金线是 smart zone 阈值`}>
      <Text style={muted(c)}>上下文</Text>
      <Bar ratio={used / scale} color={near ? c.statusWarning : c.accent} marker={ctx.thresholdTokens ? { ratio: ctx.thresholdTokens / scale, color: c.statusWarning } : null} />
      <Text numberOfLines={1} style={{ color: near ? c.statusWarning : c.foregroundMuted, fontSize: FONT.tiny, flexShrink: 0 }}>{text}</Text>
    </View>
  );
}

const TODO_SHOWN = 7;

export function SessionCardView({ card, extra }: { card: SessionCard; extra?: ReactNode }) {
  const { c, now, hostName, cards, navigation, clientHostId, select, tickets } = usePanel();
  const faded = card.lifecycle !== 'active';
  const stateColor = sessionStateColor(c, card.state);
  const stateLabel = card.pendingPermissions > 0 ? '等待审批' : card.pendingQuestions > 0 ? '等待回答' : SESSION_STATE_LABELS[card.state];
  const replacer = card.replacedBy ? cards.get(card.replacedBy)?.title ?? '接替会话' : null;
  const otherTickets = card.tickets.length > 1 ? card.tickets.length - 1 : 0;
  const plan = openAgentPlan(navigation, card.agentId, card.hostId, clientHostId);
  const open = plan.kind === 'open' && navigation ? () => navigation.openAgent(plan.input) : null;
  const todo = card.todo;
  return (
    <View style={{ borderWidth: 1, borderColor: c.border, borderRadius: 7, backgroundColor: c.surface0, padding: 9, gap: 6, opacity: faded ? 0.55 : 1 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <Dot color={stateColor} />
        <Text numberOfLines={1} style={{ flex: 1, color: c.foreground, fontSize: FONT.body, fontWeight: '600' }}>{card.title}</Text>
        <Text style={muted(c, FONT.tiny)}>{ago(card.lastActivityAt, now)}</Text>
      </View>
      {card.lifecycle === 'replaced' ? <Text numberOfLines={1} style={muted(c, FONT.tiny)}>已被接替 → {replacer}</Text> : null}
      {card.lifecycle === 'archived' ? <Text style={muted(c, FONT.tiny)}>已归档</Text> : null}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', columnGap: 10, rowGap: 2 }}>
        <Text style={muted(c)}>{card.roleLabel}</Text>
        <Text style={muted(c)}>模型 {card.model ? `${card.provider} · ${card.model}` : card.provider}</Text>
        <Text style={muted(c)}>主机 {hostName(card.hostId)}</Text>
        <Text style={{ color: stateColor, fontSize: FONT.small }}>{stateLabel}</Text>
      </View>
      {card.now ? (
        <View style={{ flexDirection: 'row', gap: 6, alignItems: 'flex-start' }}>
          <Text style={muted(c)}>{card.state === 'running' ? '现在在做' : '最近在做'}</Text>
          <Text style={{ flex: 1, color: c.foreground, fontSize: FONT.small }}>{card.now.text}</Text>
          {card.now.guessed ? <StatusChip label="推测" tone="todo" /> : null}
        </View>
      ) : null}
      {faded ? null : todo ? (
        <View style={{ gap: 3 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Text style={muted(c)}>工作项 {todo.done}/{todo.total}</Text>
            <Bar ratio={todo.total ? todo.done / todo.total : 0} color={todo.total && todo.done === todo.total ? c.statusSuccess : c.accent} />
            {otherTickets ? <Text style={muted(c, FONT.tiny)}>还关联 {otherTickets} 个其他任务</Text> : null}
          </View>
          {todo.items.slice(0, TODO_SHOWN).map((item, index) => (
            <View key={index} style={{ flexDirection: 'row', gap: 6, alignItems: 'flex-start' }}>
              <Text style={{ width: 12, fontSize: FONT.small, color: item.status === 'completed' ? c.statusSuccess : item.status === 'in_progress' ? c.accent : c.foregroundMuted }}>
                {item.status === 'completed' ? '✓' : item.status === 'in_progress' ? '◐' : '○'}
              </Text>
              <Text style={{ flex: 1, fontSize: FONT.small, color: item.status === 'completed' ? c.foregroundMuted : c.foreground }}>
                {item.status === 'in_progress' ? `${item.activeForm ?? item.text}（进行中）` : item.text}
              </Text>
            </View>
          ))}
          {todo.items.length > TODO_SHOWN ? <Text style={muted(c, FONT.tiny)}>另有 {todo.items.length - TODO_SHOWN} 项未显示</Text> : null}
        </View>
      ) : (
        <Text style={muted(c)}>{card.todoNote ?? '这个会话没有待办清单'}</Text>
      )}
      {faded ? null : <ContextLine card={card} />}
      {!faded && card.context.level === 'near' ? <Hint tone="warn" text="上下文接近 smart zone：建议在阶段边界交接" /> : null}
      {card.loop ? (
        <Hint
          tone={card.loop.level === 'looping' ? 'danger' : 'warn'}
          text={`${card.loop.level === 'looping' ? '兜圈子' : '疑似兜圈子'}：${card.loop.problem}`}
          note={card.loop.source === 'registered' ? '主会话登记' : '插件按失败记录判断'}
        />
      ) : null}
      {card.pendingPermissions > 0 ? (
        <Hint tone="danger" text={`需要你：${card.pendingPermissions} 个权限请求待批准`} action={open ? <SmallButton label="去审批" tone="danger" onPress={open} /> : null} />
      ) : null}
      {card.pendingQuestions > 0 ? (
        <Hint tone="warn" text={`在等你：${card.pendingQuestions} 个问题待回答`} action={open ? <SmallButton label="去回答" tone="primary" onPress={open} /> : null} />
      ) : null}
      {card.factsNote ? <Text style={muted(c, FONT.tiny)}>{card.factsNote}</Text> : null}
      {plan.kind === 'cross-host-unsupported' ? <Text style={muted(c, FONT.tiny)}>这个会话在{hostName(card.hostId)}；当前客户端不能跳到其他主机，请切到该主机后打开。</Text> : null}
      <View style={{ flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        {otherTickets ? card.tickets.filter(key => tickets.has(key)).slice(0, 3).map(key => (
          <Text key={key} onPress={() => select(key)} style={{ color: c.accent, fontSize: FONT.tiny }}>{tickets.get(key)!.title}</Text>
        )) : null}
        {extra}
        {open ? <SmallButton label="打开会话" onPress={open} /> : null}
      </View>
    </View>
  );
}
