import { strict as assert } from "node:assert";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { agent, canceled, completed, fixture, limited, now, resetAt } from "./quota-resume-fixture.ts";

test("三轮额度失败保留同一任务和倒计时，只查一次额度并按最新快照发送一次", async t => {
  const f = await fixture(t);
  await f.end("initial", limited);
  assert.equal(f.jobs()[0]?.resetAt, resetAt);
  const retryAt = resetAt + 30_000;
  const initialLogs = f.taskLogs();
  assert.equal(initialLogs.length, 1);
  const waitsDuringTurn = [];
  for (let i = 1; i <= 3; i++) {
    t.mock.timers.setTime(now + i * 5 * 60_000);
    await f.start(`retry-${i}`);
    waitsDuringTurn.push((await f.wait()).wait?.retryAt);
    f.setSnapshot(`retry-${i}`);
    f.setReset(resetAt + i * 1000);
    await f.end(`retry-${i}`, limited);
  }
  assert.equal(f.calls("usage"), 1);
  assert.deepEqual(f.taskLogs(), initialLogs);
  assert.deepEqual(waitsDuringTurn, [retryAt, retryAt, retryAt]);
  assert.deepEqual(f.jobs(), [{ agentId: agent.id, resetAt, updatedAt: "retry-3", phase: "pending" }]);

  t.mock.timers.tick(retryAt - Date.now());
  for (let i = 0; i < 100 && f.jobs().length > 0; i++) await delay(10);
  t.mock.timers.tick(30_000);
  assert.equal(f.calls("send"), 1);
  assert.deepEqual(f.jobs(), []);
  assert.equal((await f.wait()).wait, null);
});

test("正常结束才取消待继续任务", async t => {
  const f = await fixture(t);
  await f.end("initial", limited);
  await f.start("normal");
  assert.equal(f.jobs().length, 1);
  await f.end("normal", completed);
  assert.deepEqual(f.jobs(), []);
  assert.equal((await f.wait()).wait, null);
  assert.equal(f.calls("usage"), 1);
});

test("轮次被取消时删除待继续任务", async t => {
  const f = await fixture(t);
  await f.end("initial", limited);
  await f.start("canceled");
  assert.equal(f.jobs().length, 1);
  await f.end("canceled", canceled);
  assert.deepEqual(f.jobs(), []);
  assert.equal((await f.wait()).wait, null);
  assert.equal(f.calls("usage"), 1);
});

test("原重置时间已过且仍额度用尽时重新识别，运行中不发继续消息", async t => {
  const f = await fixture(t);
  await f.end("initial", limited);
  await f.start("past");
  assert.equal(f.jobs().length, 1);
  const inspections = f.calls("inspect");
  t.mock.timers.tick(resetAt + 30_000 - now);
  assert.equal(f.calls("inspect"), inspections);
  assert.equal(f.calls("send"), 0);
  const nextReset = resetAt + 60 * 60_000;
  f.setReset(nextReset);
  f.setSnapshot("past");
  await f.end("past", limited);
  assert.equal(f.calls("inspect"), inspections + 1);
  assert.equal(f.calls("usage"), 2);
  assert.equal(f.calls("send"), 0);
  assert.deepEqual(f.jobs(), [{ agentId: agent.id, resetAt: nextReset, updatedAt: "past", phase: "pending" }]);
});

test("新轮次开始后，前一轮尚在核对的额度检查不能排任务", async t => {
  const f = await fixture(t);
  let started!: () => void;
  const startedCheck = new Promise<void>(resolve => { started = resolve; });
  let release!: () => void;
  const finishCheck = new Promise<void>(resolve => { release = resolve; });
  f.setResumeCheck(async () => { started(); await finishCheck; });
  const previous = f.end("initial", limited);
  await startedCheck;
  await f.start("new");
  release();
  await previous;
  assert.deepEqual(f.jobs(), []);
  assert.equal((await f.wait()).wait, null);
  f.setSnapshot("new");
  await f.end("new", limited);
  assert.deepEqual(f.jobs(), [{ agentId: agent.id, resetAt, updatedAt: "new", phase: "pending" }]);
  assert.equal(f.taskLogs().length, 1);
});
