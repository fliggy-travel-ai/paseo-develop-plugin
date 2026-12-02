import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { TestContext } from "node:test";
import type { PluginHookEvents } from "@getpaseo/plugin/server";
import { ClaudeAccountsSectionSchema } from "../server/modules/usage-claude-accounts/config.ts";
import { claudeAccountsModule } from "../server/modules/usage-claude-accounts/index.ts";
import { quotaWaitStatus } from "../shared/claude-accounts.ts";

export const now = Date.parse("2026-10-30T12:00:00Z");
export const resetAt = now + 60 * 60_000;
export const agent = { id: "agent-1", provider: "claude" };
type TurnOutcome = PluginHookEvents["agent.turn.after"]["outcome"];
export const limited: TurnOutcome = { kind: "failed", error: { message: "You've hit your 5-hour limit · resets 1pm (UTC)" } };
export const completed: TurnOutcome = { kind: "completed" };
export const canceled: TurnOutcome = { kind: "canceled", reason: "interrupted" };

export type TimelineEntry = {
  timestamp: string; turnId: string | null; item: { type: string; text?: string; message?: string };
};

export async function fixture(t: TestContext) {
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
  const setLastMessage = (text: string) => json("logs.json", { items: [{ type: "assistant_message", text }] });
  setLastMessage("You've hit your 5-hour limit · resets 1pm (UTC)");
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
else if (command === "logs") console.log(fs.readFileSync(path.join(__dirname, "logs.json"), "utf8"));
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
  let timeline: TimelineEntry[] = [];
  let reads = 0;
  const paseo = { agents: { ref: () => ({ timeline: {
    refetch: async ({ cursor, limit }: { cursor?: { index: number }; limit: number }) => {
      reads++;
      const end = cursor?.index ?? timeline.length;
      const start = Math.max(0, end - limit);
      return { entries: timeline.slice(start, end), hasOlder: start > 0, startCursor: { index: start } };
    },
  } }) } };
  const jobs = () => {
    const path = join(dir, "quota", "jobs.json");
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
  };
  return {
    calls, jobs, setReset, setSnapshot, setLastMessage,
    setTimeline: (entries: TimelineEntry[]) => { timeline = entries; },
    timelineReads: () => reads,
    setResumeCheck: (check: () => Promise<void>) => { checkResume = check; },
    start: (turnId: string) => events.get("agent.turn_started")!({ agent, turnId }),
    end: (turnId: string, outcome: TurnOutcome) =>
      events.get("agent.turn_ended")!({ agent, turnId, outcome }, { paseo }),
    wait: async () => (await handlers.get(quotaWaitStatus)!({ agentId: agent.id })) as {
      wait: { retryAt: number } | null;
    },
    taskLogs: () => info.mock.calls.map(call => String(call.arguments[0])).filter(line =>
      line.startsWith("已取消待恢复任务") || line.startsWith("已安排额度恢复后继续")),
  };
}
