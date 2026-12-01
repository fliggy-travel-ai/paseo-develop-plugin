import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PluginHookEvents } from "@getpaseo/plugin/server";
import { EscalationRuntime } from "../server/modules/answer-escalation/runtime.ts";

type TurnEnd = PluginHookEvents["agent.turn.after"];
const initialTime = Date.parse("2026-10-30T09:00:00Z");
const nextDay = initialTime + 24 * 60 * 60_000;
const quotaError = "You've hit your 5-hour limit · resets 10:20am (UTC)";
const noReset = "You've hit your 5-hour limit";
const agent = {
  id: "agent-main", workspaceId: "ws-main", parentAgentId: null, provider: "claude",
  cwd: "", title: "主会话", background: false, metadata: {}, labels: { role: "main" },
  pendingPermissions: [],
};

async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: initialTime });
  const dir = await mkdtemp(join(tmpdir(), "escalation-quota-loop-"));
  type Update = (message: unknown) => void;
  let onUpdate: Update | undefined;
  let onTurnEnd: (event: TurnEnd) => Promise<void>;
  let timeline: Array<{ turnId: string; timestamp: string; item: { type: "error"; message: string } }> = [];
  const server = {
    addHook: (name: string, handler: typeof onTurnEnd) => {
      if (name === "agent.turn.after") onTurnEnd = handler;
      return () => {};
    },
  };
  const paseo = {
    agents: {
      ref: () => ({ timeline: { refetch: async () => ({ entries: timeline }) } }),
      list: async () => ({
        subscription: {
          subscribe: (handlers: { update: Update }) => { onUpdate = handlers.update; return () => {}; },
          release: async () => {},
        },
      }),
    },
  };
  const runtime = new EscalationRuntime({
    server: server as never,
    daemon: { ready: async () => ({ paseo, client: {} }) } as never,
    roles: { read: async () => ({ pinned: new Set([agent.workspaceId]), archived: new Set() }) },
    directory: dir,
    machineName: "test",
    section: { newObjects: false, quotaAlerts: { enabled: false } } as never,
    settings: { read: () => ({ enabled: false }) } as never,
    log: () => {},
  });
  await runtime.start();
  t.after(async () => { await runtime.stop(); await rm(dir, { recursive: true, force: true }); });

  const status = (value: "running" | "error", turnId: string, lastError?: string) => onUpdate!({
    type: "agent_update",
    payload: {
      kind: "upsert",
      agent: {
        ...agent, status: value, activeTurn: value === "running" ? { turnId, startedAt: new Date().toISOString() } : null,
        updatedAt: new Date().toISOString(), lastError,
      },
    },
  });
  const turn = (turnId: string, message?: string) => onTurnEnd({
    agent, turnId, outcome: message === undefined ? { kind: "completed" } : { kind: "failed", error: { message } },
  });
  return {
    status, turn,
    setTimeline: (turnId: string, message: string) => {
      timeline = [{ turnId, timestamp: new Date().toISOString(), item: { type: "error", message } }];
    },
    restart: () => runtime.start(),
    queuedErrors: async () => (await readFile(join(dir, "events.jsonl"), "utf8")).trim().split("\n")
      .map(line => JSON.parse(line))
      .filter(entry => entry.phase === "queued" && entry.notice.event === "error")
      .map(entry => entry.notice.key as string),
  };
}

test("主会话同一额度窗口连续失败三轮，两个入口合计只入队一次", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 3; i++) {
    const id = `turn-${i}`;
    f.status("running", id);
    if (i % 2 === 0) f.status("error", id, quotaError);
    await f.turn(id, quotaError);
    if (i % 2 === 1) f.status("error", id, quotaError);
    await f.turn("barrier");
    t.mock.timers.setTime(Date.now() + 5 * 60_000);
  }
  assert.equal((await f.queuedErrors()).length, 1);
});

test("同一主会话的重置时间有变化或跨天时分别入队", async t => {
  const f = await fixture(t);
  await f.turn("first", quotaError);
  f.status("running", "second");
  f.status("error", "second", quotaError.replace("10:20am", "11:20am"));
  await f.turn("barrier");
  t.mock.timers.setTime(nextDay);
  await f.turn("third", quotaError);
  const keys = await f.queuedErrors();
  assert.equal(keys.length, 3);
  assert.match(keys[0]!, new RegExp(String(Date.parse("2026-10-30T10:20:00Z"))));
  assert.match(keys[1]!, new RegExp(String(Date.parse("2026-10-30T11:20:00Z"))));
  assert.match(keys[2]!, new RegExp(String(Date.parse("2026-10-31T10:20:00Z"))));
});

test("额度重置时间解析不到时，钩子与状态入口各自保留旧去重方式", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 3; i++) {
    await f.turn(`hook-${i}`, noReset);
    f.status("running", `state-${i}`);
    f.status("error", `state-${i}`, noReset);
    await f.turn("barrier");
  }
  const keys = await f.queuedErrors();
  assert.equal(keys.filter(key => key.startsWith("turn:")).length, 3);
  assert.equal(keys.filter(key => key.startsWith("state:")).length, 3);
});

test("重载清理尚未送达的升级事件后，同一额度窗口仍只入队一次", async t => {
  const f = await fixture(t);
  await f.turn("before", quotaError);
  t.mock.timers.setTime(initialTime + 5 * 60_000);
  await f.restart();
  f.status("running", "after");
  f.status("error", "after", quotaError);
  await f.turn("after", quotaError);
  assert.equal((await f.queuedErrors()).length, 1);
});

test("状态快照缺少额度错误文案时用同一轮时间线去重，忽略其他轮次", async t => {
  const f = await fixture(t);
  f.status("running", "limited");
  f.setTimeline("limited", quotaError);
  f.status("error", "limited");
  await f.turn("limited", quotaError);
  f.status("running", "unrelated");
  f.status("error", "unrelated", "provider disconnected");
  await f.turn("barrier");
  const keys = await f.queuedErrors();
  assert.equal(keys.length, 2);
  assert.match(keys[0]!, /^quota-error:/);
  assert.match(keys[1]!, /^state:/);
});
