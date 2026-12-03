import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { CapacitySession } from '../shared/capacity.ts';
import { calculate, stageTargets, targets, type Account, type Tier } from '../server/modules/capacity/model.ts';
import { estimateCapacity, estimateWindow, HOUR, stageRates, type Reading } from '../server/modules/capacity/stage-model.ts';
import { sessionStage } from '../server/modules/capacity/session-load.ts';

const now = Date.parse('2026-12-03T06:00:00Z');
const date = (hours: number) => new Date(now + hours * HOUR).toISOString();
const session = (id: string, role: CapacitySession['role'] = 'main'): CapacitySession =>
  ({ id, hostId: 'h1', provider: 'fixture-claude', status: 'running', role, stage: 'heavy' });

function quote(input: { provider?: string; short?: number; shortHours?: number; weekly?: number; weekHours?: number; tier?: Tier; sessions?: CapacitySession[]; week?: Reading[] }) {
  const { provider = 'fixture-claude', short = 100, shortHours = 5, weekly = 100, weekHours = 168, tier = 'max', sessions = [] } = input;
  const account = calculate({ provider, now, agents: sessions.filter(item => item.role === 'main'),
    report: { fetchedAt: date(0), report: { status: 'available', planLabel: tier,
      windows: [{ id: 'five_hour', remainingPct: short, resetsAt: date(shortHours) },
        { id: 'weekly', remainingPct: weekly, resetsAt: date(weekHours) }] } } });
  return { ...account, stage: estimateCapacity({ account, sessions, key: provider, now, week: input.week }), allocationAlgorithm: 'stage' } satisfies Account;
}

test('按工作区阶段识别主会话；空闲子会话被定时消息唤醒后重新按运行状态计', () => {
  for (const [title, expected] of [['开发中', 'heavy'], ['发布中', 'heavy'], ['复盘意见实施', 'medium'], ['复盘待审', 'light']]) {
    assert.deepEqual(sessionStage('main', 'idle', `143【${title}】容量`), { stage: expected, unknown: false });
  }
  assert.deepEqual(sessionStage('main', 'running', '143【未登记阶段】容量'), { stage: 'medium', unknown: true });
  for (const role of ['child', 'other', 'chief'] as const) {
    for (const status of ['idle', 'error', 'waiting']) assert.equal(sessionStage(role, status).stage, 'idle');
    for (const status of ['running', 'initializing']) assert.equal(sessionStage(role, status).stage, 'heavy');
  }
  assert.equal(sessionStage('child', 'running').stage, 'heavy');
  assert.equal(sessionStage('chief', 'initializing').stage, 'heavy');
});

test('典型场景：发布拥挤、主子共用、周额度见底均不会增加重任务', () => {
  const releasing = quote({ sessions: ['a', 'b', 'c'].map(id => session(id)), short: 60, shortHours: 3 });
  assert.equal(releasing.stage.canAddByStage.heavy, 0);
  assert.ok(releasing.stage.constraints.stableMarginPct! < 0);
  const shared = quote({ sessions: [session('lead'), session('child', 'child')] });
  assert.equal(shared.stage.sessions.length, 2);
  assert.equal(shared.stage.canAddByStage.heavy, 0);
  assert.equal(quote({ sessions: [session('lead')] }).stage.sessions.length, 1);
  const low = quote({ weekly: 8, weekHours: 3 });
  assert.deepEqual(low.stage.canAddByStage, { heavy: 0, medium: 0, light: 1 });
  assert.equal(quote({ weekly: 5, weekHours: 3 }).stage.canAddByStage.light, 0);
});

test('五账号周窗口实测与统一短窗口场景复验；派发和换号使用同一排序', () => {
  const accounts = [[31, 6.8], [85, 41.8], [49, 27.8], [73, 137], [45, 122]].map(([weekly, weekHours], index) =>
    quote({ provider: String.fromCharCode(65 + index), weekly, weekHours }));
  assert.deepEqual(accounts.map(({ stage }) => [stage.canAddByStage.heavy, stage.canAddByStage.light]),
    [[1, 11], [1, 11], [1, 11], [0, 1], [0, 1]]);
  assert.deepEqual(targets([...accounts].reverse(), '').map(account => account.provider), ['A', 'B', 'C']);
  assert.deepEqual(targets(accounts, 'A').map(account => account.provider), ['B', 'C']);
  assert.deepEqual(stageTargets(accounts, '', 'light').map(account => account.provider), ['A', 'B', 'C', 'D', 'E']);
  assert.deepEqual(accounts.map(({ stage }) => stage.weekly!.gapPctPerHour!.toFixed(2)), ['4.13', '1.91', '1.40', '-0.34', '-0.83']);
  const sameLogin = { ...accounts[0]!, provider: 'alias' };
  assert.deepEqual(targets([...accounts, sameLogin], 'A').map(account => account.provider), ['B', 'C']);
});

test('Pro 使用五倍先验；临近重置只允许按时结束的重任务，不作为持久迁移目标', () => {
  assert.equal(stageRates('pro').heavy, 5 * stageRates('max').heavy);
  const near = quote({ tier: 'pro', shortHours: 0.4 });
  assert.equal(near.stage.canAddByStage.heavy, 0);
  assert.ok(near.stage.shortTaskCanAddByStage.heavy >= 1);
  assert.equal(targets([near], '').length, 0);
  assert.equal(quote({ tier: 'pro' }).stage.shortTaskCanAddByStage.heavy, 0);
});

test('窗口速率使用同重置区间的最近读数，忽略回升前和其他重置区间的读数', () => {
  const reset = date(2);
  const samples = [-0.75, -0.5, -0.25].map(hours => ({
    at: now + hours * HOUR, window: { remainingPct: 60 - 10 * hours, resetsAt: reset },
  }));
  const window = { remainingPct: 60, resetsAt: reset };
  const fit = estimateWindow(window, now, now, 5, [...samples, ...samples, { at: now - HOUR, window: { remainingPct: 5, resetsAt: date(1) } }]);
  assert.equal(fit.actualRatePctPerHour, 10);
  assert.equal(fit.projectedExhaustAt, date(6));
  assert.equal(fit.rateSource, 'regression');
  assert.equal(estimateWindow({ ...window, remainingPct: 99 }, now, now, 5, samples).rateSource, 'window-average');
  assert.equal(estimateWindow({ remainingPct: 70, resetsAt: null }, now, now, 5, []).hoursToReset, 5);
  assert.equal(estimateWindow({ remainingPct: 70, resetsAt: date(0) }, now, now, 5, []).hoursToReset, null);
});


test('周重置后一小时的 2% 消耗不降级，5 小时窗口前半小时也只用阶段预测', () => {
  const recent = quote({ provider: 'recent', weekly: 98, weekHours: 167, short: 95, shortHours: 4.75 });
  const mature = quote({ provider: 'mature', weekly: 90, weekHours: 135 });
  assert.equal(recent.stage.weekly?.actualRatePctPerHour, 2);
  assert.equal(recent.stage.fiveHour?.actualRatePctPerHour, 20);
  assert.equal(recent.stage.canAddByStage.heavy, 1);
  assert.equal(targets([mature, recent], '')[0]?.provider, 'recent');
  assert.equal(recent.stage.weekly?.constraintRateSource, 'stage-prediction');
  assert.equal(recent.stage.fiveHour?.constraintRateSource, 'stage-prediction');

  const threshold = quote({ weekly: 98, weekHours: 144, short: 90, shortHours: 4.5 });
  assert.equal(threshold.stage.weekly?.constraintRateSource, 'window-average');
  assert.equal(threshold.stage.fiveHour?.constraintRateSource, 'window-average');
  assert.equal(threshold.stage.canAddByStage.heavy, 0);
});

test('周窗口近 3 小时的高消耗只展示，约束和排名用满 24 小时的窗口平均', () => {
  const weekHours = 120;
  const weekly = 90;
  const week = [-2.5, -2, -1.5, -1, -0.5].map(hours => ({
    at: now + hours * HOUR,
    window: { remainingPct: weekly - 2 * hours, resetsAt: date(weekHours) },
  }));
  const recent = quote({ provider: 'recent-spike', weekly, weekHours, week });
  const steady = quote({ provider: 'steady', weekly: 87, weekHours });
  assert.equal(recent.stage.weekly?.rateSource, 'regression');
  assert.equal(recent.stage.weekly?.actualRatePctPerHour, 2);
  assert.equal(recent.stage.constraints.weeklyMarginPct, 65);
  assert.equal(recent.stage.canAddByStage.heavy, 1);
  assert.equal(recent.stage.weekly?.constraintRateSource, 'window-average');
  assert.equal(targets([steady, recent], '')[0]?.provider, 'recent-spike');
});


test('线上 Max 快照的一重一中加十个空闲会话只按两个主会话计费', () => {
  const now = Date.parse('2026-12-03T09:43:02.725Z');
  const main = [session('heavy'), { ...session('medium'), status: 'idle', stage: 'medium' as const }];
  const idle = Array.from({ length: 10 }, (_, index) => {
    const role = [5, 6, 8].includes(index) ? 'other' : 'child';
    return { ...session(`idle-${index}`, role), status: 'idle', stage: sessionStage(role, 'idle').stage };
  });
  const account = calculate({
    provider: 'fixture-max', now, agents: main,
    report: { fetchedAt: '2026-12-03T09:40:51.894Z', report: { status: 'available', planLabel: 'max', windows: [
      { id: 'five_hour', remainingPct: 91, resetsAt: '2026-12-03T11:50:00.815188Z' },
      { id: 'weekly', remainingPct: 47, resetsAt: '2026-12-04T10:00:00.815221Z' },
    ] } },
  });
  const estimate = (sessions: CapacitySession[]) => estimateCapacity({ account, key: 'fixture', now, sessions });
  const result = estimate([...main, ...idle]);
  assert.equal(result.constraints.stableMarginPct, 18.75);
  assert.equal(result.sessions.length, 12);
  assert.ok(result.sessions.slice(2).every(item => item.stage === 'idle' && item.predictedFiveHourPctPerHour === 0));
  assert.deepEqual(result.canAddByStage, estimate(main).canAddByStage);
  assert.equal(result.canAddByStage.heavy, 0);
  assert.ok(result.shortTaskCanAddByStage.heavy > 0);

  // 保留一重一中，使用较低的实际费率校准做另一个有稳态余量的对照。
  const calibrated = { scale: 0.75, background: 0.5, conversion: 0.1, conversionIntervals: 0, pairedShort: 0, pairedWeek: 0 };
  assert.equal(estimateCapacity({ account, key: 'fixture', now, sessions: [...main, ...idle], calibration: calibrated }).canAddByStage.heavy, 1);
});
