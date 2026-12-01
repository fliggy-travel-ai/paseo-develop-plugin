/** wait-until 脚本的纯函数部分，便于测试。见 scripts/wait-until.ts。 */

const ISO_WITH_ZONE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * 解析带时区的 ISO 8601 时间，返回毫秒时间戳。
 * 只接受 `YYYY-MM-DDTHH:MM[:SS[.sss]]` 加 `Z` 或 `±HH:MM`。不带时区、格式不对或日期不存在时抛错。
 */
export function parseZonedInstant(raw: string): number {
  const text = raw.trim();
  const match = ISO_WITH_ZONE.exec(text);
  if (!match) {
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text)) throw new Error(`时间 ${text} 没有时区。请在结尾加 Z（UTC）或 ±HH:MM，例如 2026-12-01T18:20:30Z`);
    throw new Error(`时间 ${text} 不是带时区的 ISO 8601 格式。例如 2026-12-01T18:20:30Z 或 2026-12-02T02:20:30+08:00`);
  }
  const [, y, mo, d, h, mi, s = '0', ms = '0', zone] = match;
  const fields = [y, mo, d, h, mi, s].map(Number) as [number, number, number, number, number, number];
  const [year, month, day, hour, minute, second] = fields;
  const local = Date.UTC(year, month - 1, day, hour, minute, second, Number(ms.padEnd(3, '0')));
  const check = new Date(local);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) {
    throw new Error(`时间 ${text} 的日期或时刻不存在`);
  }
  let offsetMinutes = 0;
  if (zone !== 'Z') {
    const sign = zone!.startsWith('-') ? -1 : 1;
    const [oh, om] = zone!.slice(1).split(':').map(Number) as [number, number];
    if (oh > 23 || om > 59) throw new Error(`时间 ${text} 的时区偏移不合法`);
    offsetMinutes = sign * (oh * 60 + om);
  }
  return local - offsetMinutes * 60_000;
}

/** 同一时刻的 UTC 写法和本机写法（带 ±HH:MM 偏移和时区名），用于输出。 */
export function describeInstant(ms: number, timeZone?: string): string {
  const zone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ms)).map(part => [part.type, part.value]));
  const wall = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  const offset = Math.round((wall - Math.floor(ms / 1000) * 1000) / 60_000);
  const abs = Math.abs(offset);
  const sign = offset < 0 ? '-' : '+';
  const local = `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  return `UTC ${new Date(ms).toISOString()}；本机 ${local}（${zone}）`;
}

export interface WaitClock { now(): number; sleep(ms: number): Promise<void> }

/** 每段最多睡这么久再看一次时钟，避免长定时器溢出，并在机器睡眠唤醒后按真实时钟判断。 */
export const MAX_SLEEP_MS = 60_000;

/** 等到 target 时刻。已过去时立即返回。返回实际结束时的时钟读数。 */
export async function waitUntil(target: number, clock: WaitClock): Promise<number> {
  for (let now = clock.now(); now < target; now = clock.now()) await clock.sleep(Math.min(target - now, MAX_SLEEP_MS));
  return clock.now();
}
