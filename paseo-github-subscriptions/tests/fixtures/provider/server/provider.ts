import {
  negotiateProviderCapabilities,
  type ProviderRegistration,
  type ProviderEvent,
  type ProviderPrompt,
} from "@getpaseo/plugin/server/provider";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
export function fixtureProvider(): ProviderRegistration {
  return {
    id: "notification-fixture",
    label: "通知验证事件源",
    async status() {
      return { available: true };
    },
    async connect(request) {
      const capabilities = negotiateProviderCapabilities(request.capabilities, [
        "prompt.message",
        "prompt.steer",
        "permission",
        "session.persistence",
      ]);
      const listeners = new Set<(event: ProviderEvent) => void>();
      const sessions = new Map<string, { turnId: string; cwd: string; loopDelay?: number }>();
      const commandChecks = new Map<string, ReturnType<typeof setInterval>>();
      const loopTimers = new Map<string, ReturnType<typeof setTimeout>>();
      const emit = (event: ProviderEvent) => {
        for (const listener of listeners) listener(event);
      };
      const finish = (sessionId: string, text = "验证事件已处理") => {
        const s = sessions.get(sessionId)!;
        emit({
          type: "timeline.item",
          sessionId,
          item: {
            id: randomUUID(),
            type: "assistant_message",
            text,
          },
        });
        emit({
          type: "session.turn",
          sessionId,
          turnId: s.turnId,
          state: "completed",
        });
      };
      return {
        version: 1,
        capabilities,
        onEvent(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async close() {
          for (const timer of commandChecks.values()) clearInterval(timer);
          for (const timer of loopTimers.values()) clearTimeout(timer);
          listeners.clear();
          sessions.clear();
        },
        async send(input) {
          if (input.type === "catalog") {
            emit({
              type: "catalog",
              requestId: input.requestId,
              catalog: {
                models: [
                  { id: "deterministic", label: "固定事件，无模型费用" },
                ],
                modes: [],
                defaultModel: "deterministic",
              },
            });
            return;
          }
          if (input.type === "session.open") {
            sessions.set(input.sessionId, { turnId: "", cwd: input.config.cwd });
            emit({
              type: "session.opened",
              requestId: input.requestId,
              sessionId: input.sessionId,
              capabilities,
              restoration: "core",
              persistence: input.persistence ?? {
                version: 1,
                data: { sessionId: input.sessionId },
              },
              cwd: input.config.cwd,
            });
            emit({
              type: "session.config",
              sessionId: input.sessionId,
              config: {
                models: [{ id: "deterministic", label: "固定事件" }],
                modes: [],
                thinkingOptions: [],
                settings: [],
                model: "deterministic",
              },
            });
            emit({
              type: "session.ready",
              requestId: input.requestId,
              sessionId: input.sessionId,
            });
            return;
          }
          if (input.type === "session.prompt") {
            const { sessionId, prompt } = input;
            const turnId = randomUUID();
            const text =
              prompt.input.type === "message"
                ? prompt.input.content
                    .filter((p) => p.type === "text")
                    .map((p) => p.text)
                    .join("")
                : prompt.input.name;
            const previous = sessions.get(sessionId)!;
            const seed = /^finish-loop:(\d+)\b/.exec(text);
            const loopDelay = seed ? Number(seed[1]) : previous.loopDelay;
            const { cwd } = previous;
            sessions.set(sessionId, { turnId, cwd, loopDelay });
            emit({
              type: "timeline.item",
              sessionId,
              item: {
                id: randomUUID(),
                type: "user_message",
                text,
                clientMessageId: prompt.clientMessageId,
              },
            });
            emit({
              type: "session.prompt_result",
              sessionId,
              clientMessageId: prompt.clientMessageId,
              result: { type: "turn", turnId },
            });
            emit({ type: "session.turn", sessionId, turnId, state: "started" });
            if (loopDelay !== undefined && (seed || /<paseo-message [^>]*kind="agent-notification"[^>]*event="finished"/.test(text))) {
              const timer = setTimeout(() => {
                loopTimers.delete(sessionId);
                finish(sessionId, "没有新进展");
              }, loopDelay);
              loopTimers.set(sessionId, timer);
              return;
            }
            if (text === "hold-short" || text === "hold-long") {
              const callId = randomUUID();
              const tool = (running: boolean) => emit({ type: "timeline.item", sessionId, item: {
                id: randomUUID(), type: "tool_call", callId, name: "shell",
                detail: { type: "shell", command: text, ...(running ? {} : { exitCode: 0, output: "done" }) },
                status: running ? "running" : "completed", error: null,
              } });
              tool(true);
              if (text === "hold-long") {
                for (let index = 0; index < 25; index++) emit({ type: "timeline.item", sessionId, item: {
                  id: randomUUID(), type: "tool_call", callId: randomUUID(), name: `fixture-${index}`,
                  detail: { type: "plain_text", text: "验证记录" }, status: "completed", error: null,
                } });
              }
              const timer = setInterval(() => {
                if (!existsSync(join(cwd, `${text}.done`))) return;
                clearInterval(timer);
                commandChecks.delete(sessionId);
                tool(false);
                finish(sessionId);
              }, 25);
              commandChecks.set(sessionId, timer);
              return;
            }
            if (text === "ask" || /^archive-fixture:ask\b/.test(text)) {
              emit({
                type: "session.permission",
                sessionId,
                request: {
                  id: "fixture-permission",
                  kind: "question",
                  name: "AskUserQuestion",
                  title: "是否合并到 master？",
                  input: {
                    questions: [
                      {
                        question: "是否合并？",
                        options: [{ label: "合并" }, { label: "等待" }],
                      },
                    ],
                  },
                },
              });
              return;
            }
            if (text === "fail") {
              emit({
                type: "session.turn",
                sessionId,
                turnId,
                state: "failed",
                error: { message: "验证用失败，不涉及真实CI" },
              });
              return;
            }
            const contextFixture = /^context-fixture:(\d+)$/.exec(text);
            if (contextFixture) {
              emit({
                type: "session.usage", sessionId, turnId,
                usage: { inputTokens: 1200, contextWindowUsedTokens: Number(contextFixture[1]), contextWindowMaxTokens: 1_000_000 },
              });
            }
            if (text === "todo") {
              // 任务概览联调：一条待办（含进行中）和一次上下文用量。
              emit({
                type: "timeline.item",
                sessionId,
                item: {
                  id: randomUUID(),
                  type: "todo",
                  items: [
                    { text: "读需求", completed: true, status: "completed" },
                    { text: "写实现", completed: false, status: "in_progress", activeForm: "正在写实现" },
                  ],
                },
              });
              emit({
                type: "session.usage",
                sessionId,
                turnId,
                usage: { inputTokens: 1200, contextWindowUsedTokens: 4321, contextWindowMaxTokens: 200000 },
              });
            }
            if (text === "command" || text === "command-fail") {
              emit({
                type: "timeline.item",
                sessionId,
                item: {
                  id: randomUUID(),
                  type: "tool_call",
                  callId: randomUUID(),
                  name: "shell",
                  metadata:{background:true},
                  detail: {
                    type: "shell",
                    command: "验证专用命令",
                    exitCode: text === "command-fail" ? 1 : 0,
                    output: "固定测试输出",
                  },
                  status: "completed",
                  error: null,
                },
              });
            }
            finish(sessionId);
            return;
          }
          if (input.type === "session.permission") {
            emit({
              type: "session.permission_resolved",
              sessionId: input.sessionId,
              permissionId: input.permissionId,
            });
            finish(input.sessionId);
            return;
          }
          if (input.type === "session.interrupt") {
            const running = commandChecks.get(input.sessionId);
            if (running) { clearInterval(running); commandChecks.delete(input.sessionId); }
            const loopTimer = loopTimers.get(input.sessionId);
            if (loopTimer) { clearTimeout(loopTimer); loopTimers.delete(input.sessionId); }
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          }
          if ("requestId" in input)
            emit({ type: "request.completed", requestId: input.requestId });
        },
      };
    },
  };
}
