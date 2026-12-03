import { createHash } from 'node:crypto';
import type { FetchAgentTimelinePayload } from '@getpaseo/client/internal/daemon-client';

export const WINDOW_MS = 5 * 60_000;
const REQUIRED_TURNS = 8;
const MESSAGE_PREFIX = 'paseo-agent-message:';

type Entry = FetchAgentTimelinePayload['entries'][number];
export interface Sample {
  agentId: string;
  peerId: string;
  messageId: string;
  at: number;
  reply: string | null;
  reportedReply: string | null;
}

function replyFingerprint(text: string): string | null | undefined {
  const normalized = text.trim().replace(/\s+/g, ' ').replace(/[。.!！]+$/u, '').trim();
  if (!normalized || /^(?:[-—–]+|(?:没有|暂无|无)(?:新的?)?进展|no (?:new )?(?:progress|updates?))$/iu.test(normalized)) return null;
  if (normalized.length > 80) return undefined;
  return createHash('sha256').update(normalized).digest('hex');
}

/** 只接受守护进程生成的完成行，不从普通消息或工具输出里搜索提示词。 */
export function finishReport(text: string) {
  const header = /^Agent ([\w-]+) \([^\n]*\) finished\.\r?\n\r?\nServer: ([\w-]+)(?:\r?\n|$)/.exec(text);
  if (!header) return null;
  const rest = text.slice(header[0].length);
  const report = /(?:^|\r?\n)<agent-response>\r?\n([\s\S]*?)\r?\n<\/agent-response>\s*$/.exec(rest);
  if (!report && rest.includes('<agent-response>')) return null;
  const reply = replyFingerprint(report?.[1] ?? '');
  if (reply === undefined) return null;
  return { agentId: header[1]!, serverId: header[2]!, reply, pending: /^\s*It still has [^\n]+You will be notified again when it settles, errors, or needs permission\./.test(rest) };
}

export function readSample(agentId: string, serverId: string, turnId: string, entries: readonly Entry[]): Sample | null {
  const rows = entries.filter(entry => entry.turnId === turnId);
  const first = rows[0];
  const item = first?.item;
  if (!item || item.type !== 'tool_call' || item.status !== 'completed' || !item.callId.startsWith(MESSAGE_PREFIX)) return null;
  const legacy = item.name === 'agent_message' && item.agentMessage?.event === 'finished' ? item.agentMessage : null;
  if (!legacy && (item.name !== 'agent_finished' || item.detail.type !== 'plain_text')) return null;
  const report = finishReport(legacy?.text ?? (item.detail.type === 'plain_text' ? item.detail.text ?? '' : ''));
  if (!report || report.serverId !== serverId || report.agentId === agentId) return null;
  if (legacy && (legacy.sender.id !== report.agentId || (legacy.sender.serverId && legacy.sender.serverId !== serverId))) return null;
  const rest = rows.slice(1).map(row => row.item);
  if (rest.some(row => row.type !== 'assistant_message' && row.type !== 'reasoning')) return null;
  const reply = replyFingerprint(rest.flatMap(row => row.type === 'assistant_message' ? [row.text] : []).join('\n'));
  const at = Date.parse(rows.at(-1)!.timestamp);
  const messageId = item.callId.slice(MESSAGE_PREFIX.length);
  if (reply === undefined || !Number.isFinite(at) || !messageId) return null;
  return { agentId, peerId: report.agentId, messageId, at, reply, reportedReply: report.reply };
}

export const pairKey = (left: string, right: string) => JSON.stringify([left, right].sort());

export function appendSample(previous: readonly Sample[], sample: Sample): readonly Sample[] {
  if (previous.some(row => row.messageId === sample.messageId)) return previous;
  const last = previous.at(-1);
  if (last && sample.at < last.at) return [];
  const alternating = last?.agentId !== sample.agentId;
  const priorReply = previous.findLast(row => row.agentId === sample.agentId)?.reply;
  if (!alternating || (last && last.reply !== sample.reportedReply) ||
    (sample.reply !== null && priorReply !== undefined && priorReply !== sample.reply)) return [sample];
  return [...previous.filter(row => sample.at - row.at <= WINDOW_MS), sample].slice(-REQUIRED_TURNS);
}

export function confirmed(samples: readonly Sample[]): boolean {
  return samples.length === REQUIRED_TURNS &&
    samples.every(row => row.reply === null || samples.filter(other => other.agentId === row.agentId && other.reply === row.reply).length > 1);
}
