import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { ClaudeAccountsSectionSchema } from "../server/modules/usage-claude-accounts/config.ts";
import { claudeAccountsModule } from "../server/modules/usage-claude-accounts/index.ts";
import { quotaWaitStatus } from "../shared/claude-accounts.ts";

const now = Date.parse("2026-10-30T12:00:00Z");
const resetAt = now + 60 * 60_000;
const agent = { id: "agent-1", provider: "claude" };
const limited = { kind: "failed", error: { message: "You've hit your 5-hour limit · resets 1pm (UTC)" } };
const completed = { kind: "completed" };
const canceled = { kind: "canceled", reason: "interrupted" };

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "quota-resume-loop-"));
  const oldCli = process.env.PASEO_CLI;
  const cli = join(dir, "paseo");
  process.env.PASEO_CLI = cli;
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now });
  const info = t.mock.method(console, "info", () => {});
  const json = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value));
  const setSnapshot = (updatedAt: string, status = "error") => json("snapshot.json", {
    Id: agent.id, Status: status, Archived: false, UpdatedAt: updatedAt, PendingPermissions: [],
  });
  const setReset = (value: number) => json("usage.json", [{
    sourceId: "claude",
    report: { status: "available", windows: [{ id: "five_hour", usedPct: 100, resetsAt: new Date(value).toISOString() }] },
  }]);
  json("config.json", {});
  setSnapshot("initial");
  setReset(resetAt);
  writeFileSync(cli, `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const command = process.argv[2];
fs.appendFileSync(path.join(__dirname, "calls"), command + "\\n");
if (command === "usage") console.log(fs.readFileSync(path.join(__dirname, "usage.json"), "utf8"));
else if (command === "inspect") console.log(fs.readFileSync(path.join(__dirname, "snapshot.json"), "utf8"));
else if (command === "ls") console.log("[]");
else if (command === "send") console.log("{}");
else process.exit(1);
`, { mode: 0o755 });
  type Handler = (event: unknown, context?: unknown) => Promise<unknown>;
  const events = new Map<string, Handler>();
  const handlers = new Map<unknown, Handler>();
  let checkResume = async () => {};
  const context = {
    server: {
      on: (name: string, handler: Handler) => { events.set(name, handler); return () => events.delete(name); },
      handle: (method: unknown, handler: Handler) => handlers.set(method, handler),
    },
    config: ClaudeAccountsSectionSchema.parse({ autoResumeDefault: true, renewal: false }),
    stateDirectory: dir,
    baseDirectory: dir,
    services: { home: dir, daemon: { ready: async () => ({
      client: { fetchAgent: async () => { await checkResume(); return { agent: { status: "error" } }; } },
    }) } },
  };
  const cleanup = await claudeAccountsModule.register(context as never);
  const calls = (command: string) => {
    const path = join(dir, "calls");
    return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(call => call === command).length : 0;
  };
  // 留出启动扫描退出的时间，避免清理时仍有夹具进程读临时目录。
  for (let i = 0; i < 100 && calls("ls") === 0; i++) await delay(10);
  t.after(async () => {
    if (typeof cleanup === "function") await cleanup();
    if (oldCli === undefined) delete process.env.PASEO_CLI; else process.env.PASEO_CLI = oldCli;
    rmSync(dir, { recursive: true, force: true });
  });
  const paseo = { agents: { ref: () => ({ timeline: { refetch: async () => ({ entries: [] }) } }) } };
  const jobs = () => {
    const path = join(dir, "quota", "jobs.json");
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
  };
  return {
    calls, jobs, setReset, setSnapshot,
    setResumeCheck: (check: () => Promise<void>) => { checkResume = check; },
    start: (turnId: string) => events.get("agent.turn_started")!({ agent, turnId }),
    end: (turnId: string, outcome: typeof limited | typeof completed | typeof canceled) =>
      events.get("agent.turn_ended")!({ agent, turnId, outcome }, { paseo }),
    wait: async () => (await handlers.get(quotaWaitStatus)!({ agentId: agent.id })) as {
      wait: { retryAt: number } | null;
    },
    taskLogs: () => info.mock.calls.map(call => String(call.arguments[0])).filter(line =>
      line.startsWith("已取消待恢复任务") || line.startsWith("已安排额度恢复后继续")),
  };
}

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
