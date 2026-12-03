import { createHash, randomUUID } from 'node:crypto';
import type { Account } from './model.ts';
export type PublicationState = { signature: string; sentAt: number } | null;
export function publicationAccount(account: Account) {
  const { provider, tier, baseCap, warmup, live, fetchedAt, load, pace, effectiveCap, canAdd, reason, active_sessions } = account;
  const window = (value: Account['fiveHour']) => value && { remainingPct: value.remainingPct, resetsAt: value.resetsAt };
  return {
    provider, tier, baseCap, warmup, live, fetchedAt, load, pace, effectiveCap, canAdd, reason, active_sessions,
    fiveHour: window(account.fiveHour), weekly: window(account.weekly),
  };
}

export function signature(accounts: Pick<Account, 'provider' | 'canAdd' | 'live'>[], recommended?: string | null) {
  const values = [...accounts].sort((a, b) => a.provider.localeCompare(b.provider)).map(a => [a.provider, a.canAdd, a.live]);
  return createHash('sha256').update(JSON.stringify([recommended, values])).digest('hex').slice(0, 24);
}
export function shouldPublish(previous: PublicationState, next: string, now: number) {
  if (!previous) return true;
  const elapsed = now - previous.sentAt;
  return elapsed >= 6 * 3600_000 || (previous.signature !== next && elapsed >= 5 * 60_000);
}

/** 每次发送使用新键，允许同一小时内回到先前的余量。 */
export function publicationKey(value: string) { return `capacity:${value}:${randomUUID()}`; }
