import { AsyncLocalStorage } from 'node:async_hooks';

export const SLOW_CALL_MS = 5_000;

type Kind = 'hook' | 'task';
type SlowCall = { kind: Kind; name: string; durationMs: number; at: string };

export class CallTiming {
  lastSlowCall?: SlowCall;
  private readonly warn: (call: SlowCall) => void;
  private readonly now: () => Date;
  private readonly clock: () => number;

  constructor(warn: (call: SlowCall) => void, now: () => Date, clock: () => number = () => performance.now()) {
    this.warn = warn;
    this.now = now;
    this.clock = clock;
  }

  async run<T>(kind: Kind, name: string, operation: () => T): Promise<Awaited<T>> {
    const started = this.clock();
    let reported: SlowCall | undefined;
    const report = () => {
      const elapsed = this.clock() - started;
      if (elapsed <= SLOW_CALL_MS) return;
      const durationMs = Math.ceil(elapsed);
      const call = { kind, name, durationMs, at: reported?.at ?? this.now().toISOString() };
      if (!reported || this.lastSlowCall === reported) this.lastSlowCall = call;
      if (!reported) this.warn(call);
      reported = call;
    };
    const timer = setTimeout(report, SLOW_CALL_MS + 1);
    timer.unref();
    try { return await operation(); }
    finally { clearTimeout(timer); report(); }
  }
}

export const moduleTiming = new AsyncLocalStorage<CallTiming>();

/** 在所属模块上下文中测量实际的异步工作，包括 I/O。 */
export async function measureTask<T>(name: string, operation: () => T): Promise<Awaited<T>> {
  const timing = moduleTiming.getStore();
  return timing ? timing.run('task', name, operation) : await operation();
}
