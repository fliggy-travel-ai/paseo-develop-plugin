import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { MigrationJournal, MigrationRecord } from './journal.ts';
import type { MigrationAgent, MigrationPort } from './migrate.ts';
import type { Account } from './model.ts';

export const SWITCH_TIMEOUT_MS = 2 * 60 * 60_000;

export const QueuedSwitchSchema = z.strictObject({
  messageId: z.uuid(),
  fromProvider: z.string().min(1),
  toProvider: z.string().min(1),
  needId: z.string().min(1),
  afterSeq: z.number().int().nonnegative(),
  deadline: z.number().finite(),
  waitingForAnswer: z.boolean(),
  submission: z.enum(['queued', 'rejected']).optional(),
  withdrawal: z.enum(['recovered', 'manual', 'disabled', 'timeout', 'failed']).optional(),
});
export type QueuedSwitch = z.infer<typeof QueuedSwitchSchema>;

type SwitchState = 'committed' | 'queued' | 'held' | 'dispatching' | 'missing' | 'unknown';
type Withdrawal = NonNullable<QueuedSwitch['withdrawal']>;
export interface ProviderSwitchPort {
  prepare(agentId: string): Promise<number | null>;
  submit(agent: MigrationAgent, attempt: QueuedSwitch): Promise<NonNullable<QueuedSwitch['submission']>>;
  inspect(agentId: string, attempt: QueuedSwitch): Promise<SwitchState>;
  withdraw(agentId: string, messageId: string): Promise<'withdrawn' | 'not_found' | 'already_dispatching'>;
  save(agentId: string, attempt: QueuedSwitch): Promise<void>;
}

export function newSwitch(agent: MigrationAgent, toProvider: string, afterSeq: number, now: number): QueuedSwitch {
  return {
    messageId: randomUUID(), fromProvider: agent.provider.split('/')[0]!, toProvider,
    needId: (agent.labels.need || agent.labels.issue)!, afterSeq, deadline: now + SWITCH_TIMEOUT_MS,
    waitingForAnswer: (agent.pendingPermissions ?? []).some(request => request.kind === 'question'),
  };
}

function fields(agentId: string, attempt: QueuedSwitch, trigger: string | undefined) {
  return {
    oldAgentId: agentId, fromProvider: attempt.fromProvider, toProvider: attempt.toProvider,
    needId: attempt.needId, reason: trigger, method: 'provider_switch',
    switchMessageId: attempt.messageId, waitingForAnswer: attempt.waitingForAnswer,
  };
}

export async function announceQueuedSwitch(port: MigrationPort, agentId: string, attempt: QueuedSwitch, trigger: string | undefined) {
  await port.notify('main_switch_queued', fields(agentId, attempt, trigger));
}

export async function releaseMigrationLease(port: MigrationPort, id: string, lease: string) {
  const current = await port.read(id);
  if (!current) throw Error('lease_unverified');
  if (current.labels['dsh.migration-lease'] !== lease) throw Error('lease_conflict');
  const released = `released:${Date.now()}`;
  await port.update(id, { 'dsh.migration-lease': released });
  if ((await port.read(id))?.labels['dsh.migration-lease'] !== released) throw Error('lease_unverified');
}

type Resolution =
  | { kind: 'pending' | 'completed' | 'cancelled' | 'review' }
  | { kind: 'fallback'; reason: 'switch_rejected' | 'switch_failed' | 'switch_timeout' };

/** 每次只处理该会话已落盘的一条请求。切换提交或派发未明时保留原会话。 */
export async function reconcileSwitch(
  port: MigrationPort, journal: MigrationJournal, id: string, record: MigrationRecord,
  accounts: Account[], mode: 'off' | 'shadow' | 'live', now = Date.now(),
): Promise<Resolution> {
  const switching = port.switching;
  const attempt = record.switch;
  const details = attempt && fields(id, attempt, record.trigger);
  if (!switching || !attempt || !details) return { kind: 'pending' };

  const review = async (reason: string): Promise<Resolution> => {
    await journal.review(id, reason);
    await port.audit({ ...details, result: reason });
    await port.notify('lb_exception', { ...details, reason, trigger: record.trigger, autoResume: record.autoResume ?? null });
    return { kind: 'review' };
  };
  const settle = async () => {
    if (record.autoResume !== undefined) await port.setAutoResume(id, record.autoResume);
    await releaseMigrationLease(port, id, record.lease!);
    await journal.finish(id);
  };
  const inspect = () => switching.inspect(id, attempt).catch(() => 'unknown' as const);
  const agent = await port.read(id).catch(() => null);
  const expired = now >= attempt.deadline;
  if (!agent) return expired ? review('switch_outcome_unknown') : { kind: 'pending' };
  if (agent.labels['dsh.migration-lease'] !== record.lease) return review('switch_lease_conflict');

  let state = await inspect();
  if (state === 'committed') {
    await port.audit({ ...details, result: 'switched', newAgentId: id });
    await port.notify('main_provider_switched', { ...details, newAgentId: id });
    await settle();
    return { kind: 'completed' };
  }
  if (state === 'unknown' || state === 'dispatching') {
    return expired ? review('switch_outcome_unknown') : { kind: 'pending' };
  }

  const source = accounts.find(account => account.provider === attempt.fromProvider);
  const recovered = source?.live && (record.trigger === 'five_hour'
    ? (source.fiveHour?.remainingPct ?? 0) > 0
    : (source.weekly?.remainingPct ?? 0) > 5);
  const cancellation = mode !== 'live' ? 'disabled' : agent.labels['dsh.lb'] === 'manual' ? 'manual' : recovered ? 'recovered' : undefined;
  const withdrawal: Withdrawal | undefined = cancellation ?? attempt.withdrawal
    ?? (state === 'held' || (state === 'queued' && attempt.submission === 'rejected') ? 'failed'
      : state === 'queued' && expired ? 'timeout' : undefined);

  if (state === 'queued' || state === 'held') {
    if (!withdrawal) {
      if (attempt.submission !== 'queued') await switching.save(id, { ...attempt, submission: 'queued' });
      await announceQueuedSwitch(port, id, attempt, record.trigger);
      return { kind: 'pending' };
    }
    await switching.save(id, { ...attempt, withdrawal });
    const outcome = await switching.withdraw(id, attempt.messageId).catch(() => 'unknown' as const);
    if (outcome === 'already_dispatching' || outcome === 'unknown') return { kind: 'pending' };
    state = await inspect();
    if (state !== 'missing') return { kind: 'pending' };
  }

  if (state === 'missing') {
    const fallback = cancellation ? undefined : attempt.submission === 'rejected' ? 'switch_rejected'
      : withdrawal === 'timeout' ? 'switch_timeout' : withdrawal === 'failed' ? 'switch_failed' : undefined;
    if (fallback) {
      await port.audit({ ...details, result: fallback });
      await settle();
      return { kind: 'fallback', reason: fallback };
    }
    if (cancellation || attempt.withdrawal || attempt.submission === 'queued') {
      const reason = cancellation ?? attempt.withdrawal ?? 'user_withdrew';
      await port.audit({ ...details, result: 'switch_cancelled', reason });
      await port.notify('main_switch_cancelled', { ...details, reason });
      await settle();
      return { kind: 'cancelled' };
    }
  }

  return expired ? review('switch_outcome_unknown') : { kind: 'pending' };
}
