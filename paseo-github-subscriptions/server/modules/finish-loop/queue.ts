import type { PaseoApi, PaseoAgentQueueState } from '@getpaseo/client';
import type { DaemonClient } from '@getpaseo/client/internal/daemon-client';
import { parentLink } from '../../core/session-roles.ts';
import { channelHost } from '../answer-escalation/agent-channel.ts';
import type { EscalationTarget } from '../answer-escalation/config.ts';
import { finishReport, type Sample } from './detect.ts';

type Item = PaseoAgentQueueState['items'][number];
export type Address = { recipientId: string; senderId: string };

export function matchingNotice(item: Item, senderId: string, serverId: string) {
  if (item.sender.kind !== 'agent_notification' || item.sender.event !== 'finished' ||
    item.sender.agentId !== senderId || item.sender.serverId !== serverId) return null;
  const report = finishReport(item.text);
  return report?.agentId === senderId && report.serverId === serverId ? report : null;
}

export function withdrawalCandidate(queue: PaseoAgentQueueState, address: Address, serverId: string, samples: readonly Sample[]) {
  if (queue.held || queue.items.length !== 1) return null;
  const item = queue.items[0]!;
  const report = matchingNotice(item, address.senderId, serverId);
  const sender = samples.findLast(row => row.agentId === address.senderId);
  const enqueuedAt = Date.parse(item.enqueuedAt);
  if (!report?.pending || !sender || sender.reply !== report.reply || item.state !== 'queued' ||
    item.held || item.providerSwitch || item.attachments?.length || !Number.isFinite(enqueuedAt) || enqueuedAt < sender.at) return null;
  return item.id;
}

export async function lowerPriority(client: DaemonClient, paseo: PaseoApi, local: string, ids: readonly [string, string], signal: AbortSignal, target?: EscalationTarget): Promise<Address | null> {
  const [left, right] = await Promise.all(ids.map(id => client.fetchAgent(id, { timeout: 3000 }).then(result => result?.agent)));
  if (!left || !right || [left, right].some(agent => agent.archivedAt || agent.pendingPermissions?.length)) return null;
  const childOf = (child: typeof left, parent: typeof left) => {
    const link = parentLink(child);
    return link?.agentId === parent.id && (!link.serverId || link.serverId === local);
  };
  const leftChild = childOf(left, right);
  const rightChild = childOf(right, left);
  if (leftChild && rightChild) return null;
  if (leftChild || rightChild) return { recipientId: leftChild ? left.id : right.id, senderId: leftChild ? right.id : left.id };
  if (!target || (target.serverId && target.serverId !== local)) return null;
  const mains = [left, right].filter(agent => agent.labels?.role === 'main');
  if (mains.length !== 1) return null;
  const main = mains[0]!;
  const chief = main === left ? right : left;
  if (chief.labels?.role !== 'coordinator' || !chief.workspaceId ||
    !Object.entries(target.agentLabels).every(([key, value]) => chief.labels?.[key] === value)) return null;
  const workspaces = await channelHost(paseo, signal).workspaces();
  const workspace = workspaces.find(entry => entry.id === chief.workspaceId);
  return workspace && !workspace.archivedAt && workspace.labels?.includes(target.workspaceLabel)
    ? { recipientId: chief.id, senderId: main.id } : null;
}

export function watchPair(paseo: PaseoApi, [left, right]: [string, string], serverId: string, changed: () => void) {
  const seen = new Map<string, string | null>();
  const refs = [paseo.agents.ref(left).queue, paseo.agents.ref(right).queue] as const;
  const stops = refs.map((ref, index) => {
    const recipient = index === 0 ? left : right;
    const sender = index === 0 ? right : left;
    let previous: string | null = null;
    return ref.subscribe(({ items, held }) => {
      for (const item of items) {
        const report = matchingNotice(item, sender, serverId);
        if (report) seen.set(JSON.stringify([recipient, item.id]), report.reply);
      }
      while (seen.size > 32) seen.delete(seen.keys().next().value!);
      const only = items.length === 1 ? items[0] : undefined;
      const next = !held && only?.state === 'queued' && matchingNotice(only, sender, serverId) ? only.id : null;
      if (next && next !== previous) changed();
      previous = next;
    });
  });
  return {
    confirms: (samples: readonly Sample[]) => samples.slice(-2).every(row => seen.get(JSON.stringify([row.agentId, row.messageId])) === row.reportedReply),
    ref: (recipient: string) => recipient === left ? refs[0] : refs[1],
    stop: () => { for (const stop of stops) stop(); },
  };
}
