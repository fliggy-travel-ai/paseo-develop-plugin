import { strict as assert } from "node:assert";
import { test } from "node:test";
import { completed, fixture, now, resetAt, type TimelineEntry } from "./quota-resume-fixture.ts";

const quota = "[System Error] You've hit your 5-hour limit · resets 1pm (UTC)";
const minute = 60_000;

function message(offset: number, turnId: string | null, text: string): TimelineEntry {
  return { timestamp: new Date(now + offset).toISOString(), turnId, item: { type: "assistant_message", text } };
}

const oldQuota = message(-25 * minute, null, quota);

test("没有用户消息的正常轮次忽略旧额度报错，不查询、不补查、不显示标签、不发送", async t => {
  const f = await fixture(t);
  await f.start("normal");
  f.setTimeline([oldQuota, message(1_000, "normal", "本轮工作已完成")]);
  t.mock.timers.setTime(now + 2_000);
  await f.end("normal", completed);
  assert.equal(f.calls("usage"), 0);
  assert.equal((await f.wait()).wait, null);
  assert.deepEqual(f.jobs(), []);
  t.mock.timers.tick(61 * minute);
  assert.equal(f.calls("usage"), 0);
  assert.equal(f.calls("send"), 0);
});

test("本轮无消息时按开始时间排除旧的无轮次 ID 额度报错", async t => {
  const f = await fixture(t);
  await f.start("tool-only");
  f.setTimeline([
    oldQuota,
    { timestamp: new Date(now + 1_000).toISOString(), turnId: "tool-only", item: { type: "tool_call" } },
  ]);
  t.mock.timers.setTime(now + 2_000);
  await f.end("tool-only", completed);
  assert.equal(f.calls("usage"), 0);
  assert.equal((await f.wait()).wait, null);
});

test("本轮只用最后一条消息，后续正常回复使同轮较早的额度报错失效", async t => {
  const f = await fixture(t);
  await f.start("normal");
  f.setTimeline([message(1_000, "normal", quota), message(2_000, "normal", "本轮正常结束")]);
  t.mock.timers.setTime(now + 3_000);
  await f.end("normal", completed);
  assert.equal(f.calls("usage"), 0);
  assert.equal((await f.wait()).wait, null);
});

test("本轮最后一条消息为额度报错时识别等待，末尾工具条目不影响判断", async t => {
  const f = await fixture(t);
  await f.start("limited");
  f.setTimeline([
    message(1_000, "limited", "正在处理"),
    message(2_000, null, quota),
    { timestamp: new Date(now + 3_000).toISOString(), turnId: "limited", item: { type: "tool_call" } },
  ]);
  t.mock.timers.setTime(now + 4_000);
  await f.end("limited", completed);
  assert.equal(f.calls("usage"), 1);
  assert.equal((await f.wait()).wait?.retryAt, resetAt + 30_000);
});

test("重载后收到正常结束时只检查时间线最后一条消息", async t => {
  const f = await fixture(t);
  f.setTimeline([oldQuota, message(0, "normal", "本轮工作已完成")]);
  await f.end("normal", completed);
  assert.equal(f.calls("usage"), 0);
  assert.equal((await f.wait()).wait, null);
  f.setTimeline([message(0, "normal", "本轮工作已完成"), message(1_000, null, quota)]);
  t.mock.timers.setTime(now + 2_000);
  await f.end("limited", completed);
  assert.equal(f.calls("usage"), 1);
  assert.equal((await f.wait()).wait?.retryAt, resetAt + 30_000);
});

test("重载后最后一条额度报错明确属于前一轮时跳过", async t => {
  const f = await fixture(t);
  f.setTimeline([message(-1_000, "previous", quota)]);
  await f.end("normal", completed);
  assert.equal(f.calls("usage"), 0);
  assert.equal((await f.wait()).wait, null);
});

test("失败轮次只使用失败原因，额度错误无需带重置时间", async t => {
  const f = await fixture(t);
  f.setTimeline([oldQuota]);
  await f.start("ordinary-error");
  await f.end("ordinary-error", { kind: "failed", error: { message: "Provider 已断开" } });
  assert.equal(f.timelineReads(), 0);
  assert.equal(f.calls("usage"), 0);
  await f.start("quota-error");
  await f.end("quota-error", { kind: "failed", error: { message: "You've hit your 5-hour limit" } });
  assert.equal(f.timelineReads(), 0);
  assert.equal(f.calls("usage"), 1);
  assert.equal((await f.wait()).wait?.retryAt, resetAt + 30_000);
});

test("最后一条消息在较早一页时仍识别本轮额度报错", async t => {
  const f = await fixture(t);
  await f.start("limited");
  const tools = Array.from({ length: 100 }, (_, index) => ({
    timestamp: new Date(now + 2_000 + index).toISOString(), turnId: "limited", item: { type: "tool_call" },
  }));
  f.setTimeline([oldQuota, message(1_000, "limited", quota), ...tools]);
  t.mock.timers.setTime(now + 3_000);
  await f.end("limited", completed);
  assert.equal(f.timelineReads(), 2);
  assert.equal(f.calls("usage"), 1);
});
