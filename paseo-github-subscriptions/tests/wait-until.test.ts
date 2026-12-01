import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { MAX_SLEEP_MS, describeInstant, parseZonedInstant, waitUntil } from '../scripts/wait-until-lib.ts';

test('解析：接受 Z 和 ±HH:MM，同一时刻得到同一时间戳', () => {
  const utc = Date.UTC(2026, 11, 1, 18, 20, 30);
  assert.equal(parseZonedInstant('2026-12-01T18:20:30Z'), utc);
  assert.equal(parseZonedInstant('2026-12-02T02:20:30+08:00'), utc);
  assert.equal(parseZonedInstant('2026-12-01T10:20:30-08:00'), utc);
  assert.equal(parseZonedInstant('2026-12-01T18:20Z'), Date.UTC(2026, 11, 1, 18, 20));
  assert.equal(parseZonedInstant('2026-12-01T18:20:30.5Z'), utc + 500);
  assert.equal(parseZonedInstant(' 2026-12-01T18:20:30Z\n'), utc);
});

test('解析：不带时区、格式不对、日期不存在时拒绝', () => {
  assert.throws(() => parseZonedInstant('2026-12-01T18:20:30'), /没有时区/);
  assert.throws(() => parseZonedInstant('2026-12-01T18:20'), /没有时区/);
  assert.throws(() => parseZonedInstant('18:20'), /不是带时区的 ISO 8601/);
  assert.throws(() => parseZonedInstant('1820'), /不是带时区的 ISO 8601/);
  assert.throws(() => parseZonedInstant('2026-12-01 18:20:30Z'), /不是带时区的 ISO 8601/);
  assert.throws(() => parseZonedInstant('1764613230000'), /不是带时区的 ISO 8601/);
  assert.throws(() => parseZonedInstant('2026-02-30T00:00:00Z'), /不存在/);
  assert.throws(() => parseZonedInstant('2026-12-01T24:00:00Z'), /不存在/);
  assert.throws(() => parseZonedInstant('2026-12-01T18:20:30+25:00'), /偏移/);
});

test('输出：同时写 UTC 和本机时间，本机时间带时区', () => {
  const text = describeInstant(Date.UTC(2026, 11, 1, 18, 20, 30), 'America/Los_Angeles');
  assert.match(text, /UTC 2026-12-01T18:20:30\.000Z/);
  assert.match(text, /本机 2026-12-01T10:20:30-08:00（America\/Los_Angeles）/);
  assert.match(describeInstant(Date.UTC(2026, 11, 1, 18, 20, 30), 'Asia/Shanghai'), /本机 2026-12-02T02:20:30\+08:00（Asia\/Shanghai）/);
  assert.match(describeInstant(Date.UTC(2026, 6, 1, 12, 0, 0), 'America/New_York'), /本机 2026-07-01T08:00:00-04:00/);
  assert.match(describeInstant(Date.UTC(2026, 11, 1, 18, 20, 30), 'UTC'), /本机 2026-12-01T18:20:30\+00:00（UTC）/);
});

test('等待：用注入的时钟等到目标时刻，每段不超过上限', async () => {
  let now = 0; const sleeps: number[] = [];
  const clock = { now: () => now, sleep: async (ms: number) => { sleeps.push(ms); now += ms; } };
  assert.equal(await waitUntil(150_000, clock), 150_000);
  assert.deepEqual(sleeps, [MAX_SLEEP_MS, MAX_SLEEP_MS, 30_000]);
  sleeps.length = 0;
  assert.equal(await waitUntil(100, clock), 150_000);
  assert.deepEqual(sleeps, []);
});

test('等待：睡眠后时钟跳过目标（机器休眠）时立即结束', async () => {
  let now = 0; let calls = 0;
  const clock = { now: () => now, sleep: async () => { calls++; now += 10 * MAX_SLEEP_MS; } };
  assert.equal(await waitUntil(MAX_SLEEP_MS * 3, clock), MAX_SLEEP_MS * 10);
  assert.equal(calls, 1);
});

test('命令：不带时区退出码 2，已过去的时刻立即返回并打印两种时间', () => {
  const run = (arg: string) => spawnSync(process.execPath, ['--experimental-strip-types', 'scripts/wait-until.ts', arg], { cwd: process.cwd(), encoding: 'utf8' });
  const bad = run('2026-12-01T18:20:30');
  assert.equal(bad.status, 2); assert.match(bad.stderr, /没有时区/);
  const past = run('2020-01-01T00:00:00Z');
  assert.equal(past.status, 0);
  assert.match(past.stdout, /目标时刻：UTC 2020-01-01T00:00:00\.000Z；本机 /);
  assert.match(past.stdout, /已经过去/);
  assert.match(past.stdout, /已到时刻：UTC /);
});
