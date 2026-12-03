import { capacityStages, nonMainCapacityStage, type CapacitySession, type CapacityStage, type CapacitySessionStage } from '../../../shared/capacity.ts';
import type { Account, Tier } from './model.ts';

export const HOUR = 3600_000;
const RESERVE = 15;
const DEFAULT_LIFETIME = 8;
const SHORT_MIN_ELAPSED = 0.5;
const WEEK_MIN_ELAPSED = 24;

export type StageValues = Record<CapacityStage, number>;
export interface Calibration {
  scale: number;
  background: number;
  conversion: number;
  conversionIntervals: number;
  pairedShort: number;
  pairedWeek: number;
}

export function initialCalibration(tier: Tier): Calibration {
  return { scale: 1, background: tier === 'max' ? 0.5 : 2.5, conversion: 0.1, conversionIntervals: 0, pairedShort: 0, pairedWeek: 0 };
}

export function stageRates(tier: Tier, scale = 1): Record<CapacitySessionStage, number> {
  const heavy = 8.5 * (tier === 'max' ? 1 : 5) * scale;
  return { heavy, medium: heavy / 2, light: heavy / 10, idle: 0 };
}

export type Window = NonNullable<Account['fiveHour']>;
type RateSource = 'regression' | 'window-average' | 'unavailable';
export interface Reading { at: number; window: Window }
export interface WindowEstimate extends Window {
  hoursToReset: number | null;
  actualRatePctPerHour: number | null;
  evenRatePctPerHour: number | null;
  gapPctPerHour: number | null;
  projectedExhaustAt: string | null;
  rateSource: RateSource;
  constraintRateSource: RateSource | 'stage-prediction';
}
export const resetTime = (window: Window) => Date.parse(window.resetsAt ?? '');

function elapsedAtReading(window: Window, fetchedAt: number, duration: number) {
  const reset = resetTime(window);
  const elapsed = duration - (reset - fetchedAt) / HOUR;
  return reset > 0 && elapsed > 0 && elapsed <= duration ? elapsed : 0;
}

export function estimateWindow(window: Window, now: number, fetchedAt: number, duration: number, samples: Reading[]): WindowEstimate {
  const reset = resetTime(window);
  const hasReset = Number.isFinite(reset) && reset > 0;
  const hours = hasReset ? Math.min(duration, (reset - now) / HOUR) : duration;
  const elapsed = elapsedAtReading(window, fetchedAt, duration);
  let actual: number | null = null;
  let source: RateSource = 'unavailable';
  if (hours > 0 && elapsed > 0) {
    actual = (100 - window.remainingPct) / elapsed;
    source = 'window-average';
  } else if (hours > 0 && window.remainingPct === 100) {
    actual = 0;
    source = 'window-average';
  }
  if (hours > 0 && hasReset) {
    const slope = regression(window, fetchedAt, duration, samples);
    if (slope !== null) { actual = slope; source = 'regression'; }
  }
  const even = hours > 0 ? window.remainingPct / hours : null;
  const exhaustion = actual && actual > 0 ? now + window.remainingPct * HOUR / actual : null;
  return {
    ...window, hoursToReset: hours > 0 ? hours : null, actualRatePctPerHour: actual, evenRatePctPerHour: even,
    gapPctPerHour: even === null || actual === null ? null : even - actual,
    projectedExhaustAt: exhaustion !== null && exhaustion < 8.64e15 ? new Date(exhaustion).toISOString() : null,
    rateSource: source, constraintRateSource: 'unavailable',
  };
}

function regression(window: Window, at: number, duration: number, samples: Reading[]) {
  const weekly = duration === 168;
  const earliest = Math.max(at - (weekly ? 3 : 1) * HOUR, resetTime(window) - duration * HOUR);
  const points = new Map<number, number>();
  for (const sample of samples) {
    if (sample.at >= earliest && sample.at < at && resetTime(sample.window) === resetTime(window)) {
      points.set(sample.at, sample.window.remainingPct);
    }
  }
  points.set(at, window.remainingPct);
  const sorted = [...points].sort(([a], [b]) => a - b);
  // 回升会打断连续观测。回归只用最近一次回升之后的点。
  let start = 0;
  sorted.forEach(([, remaining], index) => {
    if (index && remaining > sorted[index - 1]![1]) start = index;
  });
  const span = at - sorted[start]![0];
  const segment = sorted.slice(start);
  if (segment.length < (weekly ? 6 : 4) || span < (weekly ? 1 : 0.5) * HOUR) return null;
  const x = segment.map(([time]) => (time - at) / HOUR);
  const y = segment.map(([, remaining]) => remaining);
  const meanX = x.reduce((total, value) => total + value, 0) / x.length;
  const meanY = y.reduce((total, value) => total + value, 0) / y.length;
  const covariance = x.reduce((total, value, i) => total + (value - meanX) * (y[i]! - meanY), 0);
  const variance = x.reduce((total, value) => total + (value - meanX) ** 2, 0);
  return Math.max(0, -covariance / variance);
}

type CandidateGaps = Record<CapacityStage, { fiveHour: number | null; weekly: number | null; weeklyDegraded: boolean }>;
export interface StageCapacity {
  accountKey: string;
  sessions: Array<CapacitySession & { predictedFiveHourPctPerHour: number | null }>;
  fiveHour: WindowEstimate | null;
  weekly: WindowEstimate | null;
  constraints: { untilResetMarginPct: number | null; stableMarginPct: number | null; weeklyMarginPct: number | null };
  canAddByStage: StageValues;
  shortTaskCanAddByStage: StageValues;
  candidateGaps: CandidateGaps;
  reason: string;
  rank: number | null;
  calibration: { scale: number; backgroundPctPerHour: number; weeklyConversion: number } | null;
}

const emptySlots = (): StageValues => ({ heavy: 0, medium: 0, light: 0 });
const nonnegativeFloor = (value: number) => Math.max(0, Math.floor(value + 1e-9));

export function estimateCapacity(input: {
  account: Account; key: string; sessions: CapacitySession[]; now: number;
  missingPeer?: boolean; calibration?: Calibration; short?: Reading[]; week?: Reading[]; lifetimes?: Partial<StageValues>;
}): StageCapacity {
  const { account, key, now } = input;
  const age = Date.parse(account.fetchedAt ?? '');
  const fiveHour = account.fiveHour && estimateWindow(account.fiveHour, now, age, 5, input.short ?? []);
  const weekly = account.weekly && estimateWindow(account.weekly, now, age, 168, input.week ?? []);
  const calibration = account.tier && (input.calibration ?? initialCalibration(account.tier));
  const rates = account.tier && calibration ? stageRates(account.tier, calibration.scale) : null;
  const sessions = input.sessions.map(session => {
    const stage = session.role === 'main' ? session.stage : nonMainCapacityStage(session.status);
    return { ...session, stage, predictedFiveHourPctPerHour: stage === 'idle' ? 0 : rates?.[stage] ?? null };
  });
  const canAddByStage = emptySlots();
  const shortTaskCanAddByStage = emptySlots();
  const candidateGaps: CandidateGaps = {
    heavy: { fiveHour: null, weekly: null, weeklyDegraded: false },
    medium: { fiveHour: null, weekly: null, weeklyDegraded: false },
    light: { fiveHour: null, weekly: null, weeklyDegraded: false },
  };
  const constraints: StageCapacity['constraints'] = { untilResetMarginPct: null, stableMarginPct: null, weeklyMarginPct: null };
  const result: StageCapacity = {
    accountKey: key, sessions, fiveHour, weekly, constraints, canAddByStage, shortTaskCanAddByStage, candidateGaps,
    reason: account.reason ?? '', rank: null,
    calibration: calibration && { scale: calibration.scale, backgroundPctPerHour: calibration.background, weeklyConversion: calibration.conversion },
  };
  if (account.reason || !fiveHour || !weekly || !rates || !calibration) return result;
  const shortHours = fiveHour.hoursToReset;
  const weekHours = weekly.hoursToReset;
  if (shortHours === null || weekHours === null) return { ...result, reason: '等待已重置窗口的新读数' };
  const predicted = calibration.background + sessions.reduce((sum, session) => sum + (session.predictedFiveHourPctPerHour ?? 0), 0);
  const observedShort = elapsedAtReading(fiveHour, age, 5) >= SHORT_MIN_ELAPSED
    ? fiveHour.actualRatePctPerHour : null;
  const useObservedShort = observedShort !== null && observedShort > predicted;
  const baselineShort = useObservedShort ? observedShort : predicted;
  fiveHour.constraintRateSource = useObservedShort ? fiveHour.rateSource : 'stage-prediction';

  const k = calibration.conversion;
  const elapsedWeek = elapsedAtReading(weekly, age, 168);
  const useWeekAverage = elapsedWeek >= WEEK_MIN_ELAPSED;
  const baselineWeek = useWeekAverage ? (100 - weekly.remainingPct) / elapsedWeek
    : predicted * k * Math.min(weekHours, DEFAULT_LIFETIME) / weekHours;
  weekly.constraintRateSource = useWeekAverage ? 'window-average' : 'stage-prediction';
  const startup = account.tier === 'max' ? 3 : 15;
  const shortMargin = fiveHour.remainingPct - RESERVE - baselineShort * shortHours;
  const steadyMargin = (100 - RESERVE) - predicted * 5;
  const weekMargin = weekly.remainingPct - baselineWeek * weekHours;
  Object.assign(constraints, { untilResetMarginPct: shortMargin, stableMarginPct: steadyMargin, weeklyMarginPct: weekMargin });
  if (input.missingPeer) return { ...result, reason: '同账号远端会话负载暂不可读' };
  if (weekly.remainingPct <= 5) return { ...result, reason: '周额度不超过 5%' };

  const warmupLimit = account.warmup ? Math.max(0, Math.floor(account.baseCap / 2) - sessions.filter(session => session.stage !== 'idle').length) : Infinity;
  const weekCostOf = (stage: CapacityStage, duration: number) => k * (rates[stage] * Math.min(weekHours, duration) + startup);
  const weekLimited = weekly.remainingPct <= 10 || weekMargin < weekCostOf('heavy', input.lifetimes?.heavy ?? DEFAULT_LIFETIME);
  for (const stage of capacityStages) {
    const stopAtResetCost = rates[stage] * shortHours + startup;
    const weekCost = weekCostOf(stage, input.lifetimes?.[stage] ?? DEFAULT_LIFETIME);
    const byReset = nonnegativeFloor(shortMargin / stopAtResetCost);
    const bySteady = nonnegativeFloor(steadyMargin / (5 * rates[stage]));
    const byWeek = nonnegativeFloor(weekMargin / weekCost);
    const degraded = stage === 'light' && (weekLimited || byWeek === 0);
    const weekSlots = degraded ? 1 : weekLimited ? 0 : byWeek;
    canAddByStage[stage] = Math.min(byReset, bySteady, weekSlots, warmupLimit);
    const shortTaskWeekCost = weekCostOf(stage, shortHours);
    const shortTaskWeekSlots = degraded ? 1 : weekLimited ? 0 : nonnegativeFloor(weekMargin / shortTaskWeekCost);
    shortTaskCanAddByStage[stage] = Math.min(byReset, shortTaskWeekSlots, warmupLimit);
    candidateGaps[stage] = { fiveHour: (shortMargin - stopAtResetCost) / shortHours, weekly: (weekMargin - weekCost) / weekHours, weeklyDegraded: degraded };
  }
  result.reason = canAddByStage.heavy > 0 ? '按候选周差距、5 小时差距排序'
    : canAddByStage.light > 0 && (weekLimited || candidateGaps.heavy.weekly! < 0) ? '周约束仅接轻负载'
    : shortMargin < rates.heavy * shortHours + startup ? '5 小时重置前余量不足'
    : steadyMargin < rates.heavy * 5 ? '5 小时稳态余量不足'
    : warmupLimit < 1 ? '预热并发已满' : '周约束余量不足';
  return result;
}
