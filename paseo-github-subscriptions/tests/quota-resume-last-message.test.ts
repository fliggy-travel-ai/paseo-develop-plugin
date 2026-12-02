import { strict as assert } from "node:assert";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fixture, limited, resetAt } from "./quota-resume-fixture.ts";

// 任务可能来自旧版本或错误的识别：到期时会话最后一条消息不是额度报错，就不发送继续消息。
test("到期时最后一条消息不是额度报错，作废任务且不发送继续消息", async t => {
  const f = await fixture(t);
  await f.end("initial", limited);
  assert.equal(f.jobs().length, 1);
  f.setLastMessage("工作已经完成，没有需要继续的事项。");
  t.mock.timers.tick(resetAt + 30_000 - Date.now());
  for (let i = 0; i < 100 && f.jobs().length > 0; i++) await delay(10);
  assert.equal(f.calls("logs"), 1);
  assert.equal(f.calls("send"), 0);
  assert.deepEqual(f.jobs(), []);
  assert.equal((await f.wait()).wait, null);
});

test("到期时最后一条消息仍是额度报错，只发送一次继续消息", async t => {
  const f = await fixture(t);
  await f.end("initial", limited);
  t.mock.timers.tick(resetAt + 30_000 - Date.now());
  for (let i = 0; i < 100 && f.jobs().length > 0; i++) await delay(10);
  t.mock.timers.tick(30_000);
  assert.equal(f.calls("send"), 1);
  assert.deepEqual(f.jobs(), []);
});
