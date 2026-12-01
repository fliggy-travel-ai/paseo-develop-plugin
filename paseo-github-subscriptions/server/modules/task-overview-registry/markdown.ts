import {
  SESSION_STATE_LABELS,
  TICKET_STATUS_LABELS,
  type GetInput,
  type TaskOverviewEvent,
  type TaskOverviewView,
} from '../../../shared/task-overview.ts';
import { eventsSince } from '../../../shared/task-overview-events.ts';

const tokens = (value: number | undefined) => (value === undefined ? '?' : value >= 1000 ? `${Math.round(value / 1000)}k` : String(value));

/** 工具 `task_overview_get` 的返回：压缩的 Markdown。 */
export function formatOverviewMarkdown(view: TaskOverviewView, input: GetInput, events: readonly TaskOverviewEvent[]): string {
  if (view.status !== 'ok' || !view.need) return view.message ?? '没有任务概览';
  const lines: string[] = [];
  lines.push(`# ${view.need.key} ${view.need.title}（版本 ${view.revision}${view.partial ? '，部分数据' : ''}）`);
  const stage = view.stages.current ? `${view.stages.current}${view.stages.paused ? '（暂停）' : ''}` : `未知（${view.stages.problem ?? '工作区名解析不出阶段'}）`;
  lines.push(`阶段：${stage}`);
  const counts = Object.entries(view.counts).filter(([, count]) => count > 0).map(([status, count]) => `${TICKET_STATUS_LABELS[status as keyof typeof TICKET_STATUS_LABELS]} ${count}`);
  lines.push(`工单：${view.tickets.length} 项${counts.length ? `（${counts.join('、')}）` : ''}；需要你 ${view.attention.needYou}，在等你 ${view.attention.waitingYou}，兜圈子 ${view.attention.looping}`);
  for (const host of view.hosts) if (host.state !== 'ok') lines.push(`主机 ${host.name}：${host.state}${host.error ? `，${host.error}` : ''}`);
  if (view.attention.items.length) {
    lines.push('## 卡点');
    for (const item of view.attention.items) lines.push(`- ${item.text}${item.ticketTitle ? `（${item.ticketTitle}）` : ''}`);
  }
  lines.push('## 工单');
  for (const node of view.tickets) {
    const deps = node.dependsOn.length ? ` 依赖:${node.dependsOn.join(',')}` : '';
    const pr = node.pr ? ` PR:${node.pr.state}/${node.pr.checks}` : node.prUrl ? ' PR:未读' : '';
    lines.push(`- ${node.key} 「${node.title}」[${node.label}]${node.line ? ` ${node.line}` : ''}${deps}${pr} 会话:${node.sessions.length}`);
  }
  if (view.unlinked.length) {
    const titles = view.unlinked.map(id => `${view.sessions.find(card => card.agentId === id)?.title ?? id}（${id}）`);
    lines.push(`## 未关联任务的子会话\n- ${titles.join('\n- ')}`);
  }
  const include = new Set(input.include);
  if (include.has('sessions') || include.has('context')) {
    lines.push('## 子会话');
    for (const card of view.sessions) {
      const parts = [`${card.agentId} 「${card.title}」 ${card.roleLabel} ${SESSION_STATE_LABELS[card.state]}`];
      if (card.lifecycle !== 'active') parts.push(card.lifecycle === 'replaced' ? `被接替→${card.replacedBy ?? '?'}` : '已归档');
      if (include.has('sessions')) {
        if (card.tickets.length) parts.push(`工单:${card.tickets.join(',')}`);
        if (card.todo) parts.push(`待办 ${card.todo.done}/${card.todo.total}`);
        if (card.now) parts.push(`在做:${card.now.text}${card.now.guessed ? '(推测)' : ''}`);
        if (card.loop) parts.push(`${card.loop.level === 'looping' ? '兜圈子' : '疑似兜圈子'}:${card.loop.problem}`);
      }
      if (include.has('context')) {
        const context = card.context;
        parts.push(context.source === 'unknown'
          ? `上下文 未知${context.needsManualCheck ? '（请人工检查）' : ''}`
          : `上下文 ${tokens(context.usedTokens)}/${tokens(context.maxTokens)} 来源:${context.source}${context.level === 'near' ? ' 接近 smart zone' : ''}`);
      }
      if (card.factsNote) parts.push(`（${card.factsNote}）`);
      lines.push(`- ${parts.join(' ')}`);
    }
  }
  if (include.has('events')) {
    const list = eventsSince(events, input.eventsSince);
    lines.push(`## 事件（${list.length} 条）`);
    for (const event of list) lines.push(`- ${event.at} ${event.text}`);
  }
  return lines.join('\n');
}
