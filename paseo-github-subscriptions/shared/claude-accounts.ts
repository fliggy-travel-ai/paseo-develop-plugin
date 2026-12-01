import { defineRpc } from '@getpaseo/plugin';
import { z } from 'zod';

/** Claude 账号额度（模块 usage.claudeAccounts）的页面契约。RPC 约定见 #1737 评论 6728145308。 */
export const ClaudeAccountSchema = z.strictObject({
  providerId: z.string(),
  label: z.string(),
  email: z.string().nullable(),
  appleLogin: z.boolean(),
  configDir: z.string(),
  needsRelogin: z.boolean(),
  remainingPct: z.number().nullable(),
});

export const ClaudeAccountsSnapshotSchema = z.strictObject({
  enabled: z.boolean(),
  accounts: z.array(ClaudeAccountSchema),
  quotaName: z.strictObject({
    enabled: z.boolean(),
    lowestRemainingPct: z.number().nullable(),
    autoResumeDefault: z.boolean(),
    hiddenBuiltinSources: z.array(z.string()),
  }),
  error: z.string().nullable(),
});
export type ClaudeAccountsSnapshot = z.infer<typeof ClaudeAccountsSnapshotSchema>;

export const claudeAccountsSnapshot = defineRpc({ name: 'claude-accounts.snapshot', input: z.object({}), output: ClaudeAccountsSnapshotSchema });
export const claudeAccountsConfigure = defineRpc({
  name: 'claude-accounts.configure',
  input: z.strictObject({ autoResumeDefault: z.boolean().optional() }),
  output: ClaudeAccountsSnapshotSchema,
});
export const claudeAccountsRename = defineRpc({
  name: 'claude-accounts.rename',
  input: z.strictObject({ providerId: z.string().min(1), label: z.string().min(1).max(80).optional(), realEmail: z.string().min(3).max(200).optional() }),
  output: ClaudeAccountsSnapshotSchema,
});
/** 聊天中额度不足卡片用：读取这个会话的自动继续状态，开关自动继续。 */
export const quotaRetryStatus = defineRpc({
  name: 'claude-accounts.retry-status',
  input: z.object({ agentId: z.string(), text: z.string().max(65536), messageId: z.string().optional(), timestamp: z.number().optional() }),
  output: z.object({ retryAt: z.number().nullable(), enabled: z.boolean() }),
});
export const quotaSetAutoResume = defineRpc({
  name: 'claude-accounts.set-auto-resume',
  input: z.object({ agentId: z.string(), enabled: z.boolean() }),
  output: z.object({ enabled: z.boolean() }),
});
/**
 * 会话的额度等待状态。
 * - waiting：已排上继续任务，重置前；retryAt 为继续时间。
 * - estimated：还没排上任务，只有消息原文中的重置时间；retryAt 为预计恢复时间，不能确认会继续。
 * - checking：已识别额度用尽，重置时间未确认。
 * - resuming：已到时间、自动继续开着，正在检查会话并发送继续消息。
 * - recovered：已到时间、自动继续关着。额度已恢复，用户开启自动继续后约 30 秒内继续。
 */
export const QuotaWaitSchema = z.strictObject({
  agentId: z.string(),
  phase: z.enum(['waiting', 'estimated', 'checking', 'resuming', 'recovered']),
  retryAt: z.number().nullable(),
  autoResume: z.boolean(),
});
export type QuotaWait = z.infer<typeof QuotaWaitSchema>;
/** 输入框上方标签用：列出所有在等额度的会话，不依赖消息原文。 */
export const quotaWaits = defineRpc({
  name: 'claude-accounts.quota-waits',
  input: z.object({}),
  output: z.strictObject({ waits: z.array(QuotaWaitSchema) }),
});
/** 按会话读取额度等待状态；wait 为 null 表示不在等额度。 */
export const quotaWaitStatus = defineRpc({
  name: 'claude-accounts.quota-wait-status',
  input: z.object({ agentId: z.string().min(1) }),
  output: z.strictObject({ wait: QuotaWaitSchema.nullable() }),
});
export const quotaRow = z.object({ text: z.string(), messageId: z.string().optional(), phase: z.enum(['streaming', 'complete']) });

export const QUOTA_LIMIT_TEXT = /you(?:'|’)ve hit your (?:(?:session|usage|5.hour) )?limit/i;

const QUOTA_RESET_TIME = /\bresets(?:\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*)\))?/i;

function zonedParts(ms: number, formatter: Intl.DateTimeFormat) {
  const map = new Map(formatter.formatToParts(new Date(ms)).map(part => [part.type, part.value]));
  const rawHour = Number(map.get('hour'));
  return {
    year: Number(map.get('year')),
    month: Number(map.get('month')),
    day: Number(map.get('day')),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number(map.get('minute')),
    second: Number(map.get('second')),
  };
}

function zonedWallClockToUtc(year: number, month: number, day: number, hour: number, minute: number, formatter: Intl.DateTimeFormat): number {
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let utc = targetAsUtc;
  for (let i = 0; i < 2; i += 1) {
    const parts = zonedParts(utc, formatter);
    const actualAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, 0);
    const delta = targetAsUtc - actualAsUtc;
    utc += delta;
    if (delta === 0) break;
  }
  return utc;
}

/**
 * 从额度提示文本（如 `· resets 2:50am (America/New_York)`）解析下一次重置时间戳（毫秒）。
 * 解析失败或时区非法时返回 null。
 */
export function parseQuotaResetAt(text: string, referenceNow = Date.now()): number | null {
  if (!Number.isFinite(referenceNow)) return null;
  const match = QUOTA_RESET_TIME.exec(text);
  if (!match) return null;
  const rawHour = Number(match[1]);
  const rawMinute = match[2] !== undefined ? Number(match[2]) : 0;
  const meridiem = match[3]?.toLowerCase();
  const timeZone = match[4];
  if (!Number.isInteger(rawHour) || !Number.isInteger(rawMinute) || rawMinute < 0 || rawMinute > 59) return null;
  let hour: number;
  if (meridiem) {
    if (rawHour < 1 || rawHour > 12) return null;
    hour = meridiem === 'am' ? (rawHour === 12 ? 0 : rawHour) : (rawHour === 12 ? 12 : rawHour + 12);
  } else {
    if (match[2] === undefined || rawHour < 0 || rawHour > 23) return null;
    hour = rawHour;
  }
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      ...(timeZone ? { timeZone } : {}),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    return null;
  }
  const nowParts = zonedParts(referenceNow, formatter);
  const todayCandidate = zonedWallClockToUtc(nowParts.year, nowParts.month, nowParts.day, hour, rawMinute, formatter);
  if (todayCandidate > referenceNow) return todayCandidate;
  const nextDate = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day + 1));
  const tomorrowCandidate = zonedWallClockToUtc(nextDate.getUTCFullYear(), nextDate.getUTCMonth() + 1, nextDate.getUTCDate(), hour, rawMinute, formatter);
  return tomorrowCandidate > referenceNow ? tomorrowCandidate : null;
}
