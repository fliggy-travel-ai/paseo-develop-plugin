/** 只输出汇总。历史日志缺少决策输入时，不用当前余额替代。 */
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { z } from 'zod';

const resultSchema = z.object({
  recordedAt: z.string(), result: z.string(), reason: z.string().optional(), toProvider: z.string().optional(),
});
const [path, since, until] = process.argv.slice(2);
const start = Date.parse(since ?? '');
const end = Date.parse(until ?? '');
if (!path || !since || !until || !Number.isFinite(start) || !Number.isFinite(end) || end <= start
  || !/(?:Z|[+-]\d\d:\d\d)$/.test(since) || !/(?:Z|[+-]\d\d:\d\d)$/.test(until)) {
  throw Error('用法：capacity-replay.ts <migrations.jsonl> <含时区起点> <不含的终点>');
}
const outcomes = new Map<string, number>();
const reasons = new Map<string, number>();
let rows = 0;
let targets = 0;
let invalid = 0;
const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
for await (const line of lines) {
  if (!line.trim()) continue;
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { invalid++; continue; }
  const row = resultSchema.safeParse(raw);
  if (!row.success) continue;
  const time = Date.parse(row.data.recordedAt);
  if (!Number.isFinite(time) || time < start || time >= end) continue;
  rows++;
  if (row.data.toProvider) targets++;
  const outcome = ['migrated', 'no_target', 'shadow', 'manual'].includes(row.data.result) ? row.data.result : 'other';
  const reason = ['weekly', 'five_hour'].includes(row.data.reason ?? '') ? row.data.reason! : 'other';
  outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
  reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
}
console.log(JSON.stringify({
  since, until, rows, targets, invalid, outcomes: Object.fromEntries(outcomes), reasons: Object.fromEntries(reasons),
  comparableDecisions: 0, admissionLeadTime: null, falseRejections: null, fleetZeroCapacityHours: null,
  note: '迁移日志缺少决策前的双窗口读数、阶段和同账号负载。需同一时点采样才能重算排序与余量。',
}, null, 2));
