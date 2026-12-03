import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { capacitySessionSchema, capacityStages } from '../../../shared/capacity.ts';
import { HOUR, initialCalibration, resetTime, stageRates, type Reading, type StageValues } from './stage-model.ts';

const INTERVAL = 10 * 60_000;
const DAY = 24 * HOUR;
const MAX_BYTES = 20 * 1024 * 1024;
const RETENTION = 8;
const SAMPLE_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const number = z.number().finite();
const windowSchema = z.object({ remainingPct: number.min(0).max(100), resetsAt: z.string().nullable() });
const measurementSchema = z.object({
  key: z.string(), tier: z.enum(['max', 'pro']), fetchedAt: number,
  fiveHour: windowSchema, weekly: windowSchema,
  sessions: z.array(capacitySessionSchema.omit({ provider: true, status: true })),
});
const calibrationSchema = z.object({
  scale: number.min(0.5).max(3), background: number.min(0),
  conversion: number.min(0.01).max(0.5), conversionIntervals: number.int().min(0),
  pairedShort: number.min(0), pairedWeek: number.min(0),
});
const sampleSchema = measurementSchema.extend({
  calibration: calibrationSchema,
  error: z.object({ actual: number, predicted: number, delta: number }).nullable(),
});
const rowSchema = z.object({ at: number, accounts: z.array(sampleSchema), shares: z.record(z.string(), z.array(z.string())) });
type Row = z.infer<typeof rowSchema>;
type Measurement = z.infer<typeof measurementSchema>;
export type CapacitySample = z.infer<typeof sampleSchema>;
type Sample = CapacitySample;
export const parseCapacitySampleRows = (content: string) =>
  content.split('\n').filter(Boolean).map(line => rowSchema.parse(JSON.parse(line)));

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const smooth = (before: number, now: number) => before * 0.8 + now * 0.2;
// 旧记录没有状态，非主会话过去只有 running/initializing 会标重。
export function sampledStage(session: Measurement['sessions'][number]) {
  return session.role !== 'main' && session.stage !== 'heavy' ? 'idle' : session.stage;
}

const sessionKey = (session: Measurement['sessions'][number]) => JSON.stringify([session.hostId, session.id, sampledStage(session)]);

function delta(previous: Sample['fiveHour'], current: Sample['fiveHour'], at: number) {
  return resetTime(previous) === resetTime(current) && resetTime(current) > at && current.remainingPct <= previous.remainingPct
    ? previous.remainingPct - current.remainingPct : null;
}

export function calibrate(measurement: Measurement, previous?: Sample, contiguous = true): Sample {
  const { fetchedAt, tier, fiveHour, weekly, sessions } = measurement;
  const calibration = { ...(previous?.tier === tier ? previous.calibration : initialCalibration(tier)) };
  const current = { ...measurement, calibration, error: null } satisfies Sample;
  if (!contiguous || !previous || previous.tier !== tier || fetchedAt <= previous.fetchedAt || fetchedAt - previous.fetchedAt > 2 * INTERVAL) return current;
  const actual = delta(previous.fiveHour, fiveHour, fetchedAt);
  const weekDelta = delta(previous.weekly, weekly, fetchedAt);
  const signature = (items: Measurement['sessions']) => items.map(sessionKey).sort().join('\n');
  if (actual === null || weekDelta === null || signature(previous.sessions) !== signature(sessions)) return current;
  const hours = (fetchedAt - previous.fetchedAt) / HOUR;
  const base = stageRates(tier);
  const sessionRate = sessions.reduce((sum, session) => sum + base[sampledStage(session)], 0);
  const predicted = (calibration.background + sessionRate * calibration.scale) * hours;
  if (sessionRate === 0) {
    calibration.background = smooth(calibration.background, clamp(actual / hours, 0, base.heavy));
  } else {
    const net = actual / hours - calibration.background;
    if (actual >= 0.1 && net > 0) calibration.scale = smooth(calibration.scale, clamp(net / sessionRate, 0.5, 3));
  }
  if (actual > 0) {
    calibration.conversionIntervals++;
    calibration.pairedShort += actual;
    calibration.pairedWeek += weekDelta;
    if (calibration.conversionIntervals >= 12 && calibration.pairedShort >= 10) {
      const ratio = calibration.pairedWeek / calibration.pairedShort;
      if (ratio >= 0.01 && ratio <= 0.5) calibration.conversion = smooth(calibration.conversion, ratio);
      calibration.conversionIntervals = 0;
      calibration.pairedShort = 0;
      calibration.pairedWeek = 0;
    }
  }
  return { ...current, error: { actual, predicted, delta: actual - predicted } };
}

const dayOf = (time: number) => new Date(time).toISOString().slice(0, 10);
const knownFiles = async (directory: string) => (await readdir(directory).catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return [];
  throw error;
})).filter(file => SAMPLE_FILE.test(file)).sort();

export class CapacitySamples {
  private readonly directory: string;
  private loaded?: Promise<void>;
  private rows: Row[] = [];
  private writing = Promise.resolve();
  failed = false;

  constructor(directory: string) { this.directory = directory; }

  ready(now: number) {
    this.loaded ??= this.load(now);
    return this.loaded;
  }

  private async load(now: number) {
    let size = 0;
    const earliest = dayOf(now - (RETENTION - 1) * DAY);
    const files = (await knownFiles(this.directory)).filter(file => file >= earliest);
    for (const file of files.reverse()) {
      const path = join(this.directory, file);
      size += (await stat(path)).size;
      if (size > MAX_BYTES) {
        if (this.rows.length === 0) throw Error('容量采样文件超出大小上限');
        break;
      }
      const input = await readFile(path, 'utf8');
      const rows = parseCapacitySampleRows(input);
      this.rows.unshift(...rows);
    }
    this.rows.sort((a, b) => a.at - b.at);
  }

  previousShares(): Record<string, string[]> { return this.rows.at(-1)?.shares ?? {}; }

  history(key: string, tier: string, now: number) {
    const samples = this.rows.flatMap(row => row.accounts.filter(account => account.key === key && account.tier === tier));
    const recent = samples.filter(sample => sample.fetchedAt >= now - 4 * HOUR);
    const readings = (window: 'fiveHour' | 'weekly'): Reading[] => recent.map(sample => ({ at: sample.fetchedAt, window: sample[window] }));
    return { calibration: samples.at(-1)?.calibration, short: readings('fiveHour'), week: readings('weekly'), lifetimes: this.lifetimes(samples) };
  }

  private lifetimes(samples: Sample[]): Partial<StageValues> {
    const observed = new Map<string, { stage: keyof StageValues; at: number; witnessedStart: boolean }>();
    const lifetimes: Record<keyof StageValues, number[]> = { heavy: [], medium: [], light: [] };
    let previousAt: number | undefined;
    for (const sample of samples) {
      if (previousAt !== undefined && sample.fetchedAt <= previousAt) continue;
      if (previousAt !== undefined && sample.fetchedAt - previousAt > 2 * INTERVAL) { observed.clear(); previousAt = undefined; }
      const present = new Map(sample.sessions.flatMap(session => {
        const stage = sampledStage(session);
        return stage === 'idle' ? [] : [[JSON.stringify([session.hostId, session.id]), stage] as const];
      }));
      for (const [key, value] of observed) {
        if (present.get(key) === value.stage) continue;
        if (value.witnessedStart) lifetimes[value.stage].push((sample.fetchedAt - value.at) / HOUR);
        observed.delete(key);
      }
      for (const [key, stage] of present) {
        if (!observed.has(key)) observed.set(key, { stage, at: sample.fetchedAt, witnessedStart: previousAt !== undefined });
      }
      previousAt = sample.fetchedAt;
    }
    const result: Partial<StageValues> = {};
    for (const stage of capacityStages) {
      const values = lifetimes[stage].sort((a, b) => a - b);
      if (values.length >= 10) result[stage] = values[Math.floor(values.length / 2)]!;
    }
    return result;
  }

  record(at: number, measurements: Measurement[], shares: Row['shares'], warn: (message: string) => void) {
    const next = this.writing.then(async () => {
      await this.ready(at);
      if (at - (this.rows.at(-1)?.at ?? -Infinity) < INTERVAL) return;
      const previous = new Map(this.rows.flatMap(row => row.accounts).map(sample => [sample.key, sample]));
      const recent = new Set(this.rows.at(-1)?.accounts.map(account => account.key));
      const accounts = measurements.map(measurement => calibrate(measurement, previous.get(measurement.key), recent.has(measurement.key)));
      const row: Row = { at, accounts, shares };
      const content = JSON.stringify(row) + '\n';
      const bytes = Buffer.byteLength(content);
      if (bytes > MAX_BYTES) throw Error('单次容量采样超出大小上限');
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const today = dayOf(at) + '.jsonl';
      const earliest = dayOf(at - (RETENTION - 1) * DAY) + '.jsonl';
      let total = bytes;
      for (const file of (await knownFiles(this.directory)).reverse()) {
        const path = join(this.directory, file);
        const size = (await stat(path)).size;
        if (file < earliest || total + size > MAX_BYTES) {
          // 保留今天的文件，达到上限时停止追加，等下一个分段。
          if (file === today) throw Error('当天容量采样达到大小上限');
          await unlink(path);
          this.rows = this.rows.filter(saved => dayOf(saved.at) + '.jsonl' !== file);
        } else {
          total += size;
        }
      }
      const path = join(this.directory, today);
      const existing = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      const temp = path + '.tmp';
      await writeFile(temp, existing + content, { mode: 0o600 });
      await rename(temp, path);
      this.rows.push(row);
      this.failed = false;
      if (accounts.some(sample => sample.error && Math.abs(sample.error.delta) > 3
        && Math.abs(sample.error.delta) > sample.error.predicted / 2)) warn('账号容量预测与实测相差超过阈值');
    });
    this.writing = next.catch(() => { this.failed = true; });
    return next;
  }
}
