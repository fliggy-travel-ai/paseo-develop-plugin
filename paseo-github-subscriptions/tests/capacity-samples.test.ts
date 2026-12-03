import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { CapacitySamples, calibrate } from '../server/modules/capacity/samples.ts';
import { HOUR } from '../server/modules/capacity/stage-model.ts';

const now = Date.parse('2026-12-03T06:00:00Z');
const tenMinutes = HOUR / 6;
const input = (time: number, short: number, week = 70): Parameters<typeof calibrate>[0] => ({
  key: 'fixture', tier: 'max', fetchedAt: time,
  fiveHour: { remainingPct: short, resetsAt: new Date(now + HOUR * 4).toISOString() },
  weekly: { remainingPct: week, resetsAt: new Date(now + HOUR * 42).toISOString() },
  sessions: [{ hostId: 'host', id: 'agent', role: 'main', stage: 'heavy' }],
});

test('EWMA 忽略重复、重置、回升和负载变化；背景只由无会话区间更新', () => {
  const first = calibrate(input(now, 100));
  const secondInput = input(now + tenMinutes, 92);
  const second = calibrate(secondInput, first);
  assert.ok(second.calibration.scale > 1);
  assert.equal(second.calibration.background, 0.5);
  assert.equal(second.error?.actual, 8);
  for (const sample of [
    input(now, 90), input(now + tenMinutes, 101), { ...secondInput, sessions: [] },
    { ...secondInput, fiveHour: { ...secondInput.fiveHour, resetsAt: null } },
  ]) assert.equal(calibrate(sample, first).error, null);
  const idle = calibrate({ ...secondInput, sessions: [] }, calibrate({ ...first, sessions: [] }));
  assert.ok(idle.calibration.background > 0.5);
  assert.equal(idle.calibration.scale, 1);
  const oldChild = { hostId: 'host', id: 'child', role: 'child', stage: 'light' } as const;
  const oldSample = calibrate({ ...first, sessions: [oldChild] });
  const current = calibrate({ ...secondInput, sessions: [{ ...oldChild, stage: 'idle' }] }, oldSample);
  assert.deepEqual(current.calibration, idle.calibration);
  assert.deepEqual(current.error, idle.error);
});

test('只用成对有效读数校准周折算', () => {
  let sample = calibrate(input(now, 100, 80));
  for (let n = 1; n <= 12; n++) sample = calibrate(input(now + n * tenMinutes, 100 - 2 * n, 80 - 0.4 * n), sample);
  assert.ok(sample.calibration.conversion > 0.1);
  assert.equal(sample.calibration.conversionIntervals, 0);
});

test('采样按间隔串行写，重启保留校准；损坏文件保持原内容', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'capacity-samples-'));
  const path = join(directory, '2026-12-03.jsonl');
  try {
    const store = new CapacitySamples(directory);
    await Promise.all([store.record(now, [input(now, 100)], { remote: ['fixture'] }, () => {}),
      store.record(now + 1, [], {}, () => {})]);
    await store.record(now + tenMinutes, [input(now + tenMinutes, 92)], { remote: ['fixture'] }, () => {});
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal((await readFile(path, 'utf-8')).trim().split('\n').length, 2);
    const reopened = new CapacitySamples(directory);
    await reopened.ready(now + tenMinutes);
    assert.deepEqual(reopened.previousShares(), { remote: ['fixture'] });
    assert.ok(reopened.history('fixture', 'max', now + tenMinutes).calibration!.scale > 1);
    await writeFile(path, '{损坏\n');
    const broken = new CapacitySamples(directory);
    await assert.rejects(broken.record(now + tenMinutes, [], {}, () => {}));
    assert.equal(await readFile(path, 'utf8'), '{损坏\n');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
