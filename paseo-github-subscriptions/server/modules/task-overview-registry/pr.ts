import type { PrFacts } from '../../../shared/task-overview.ts';

/**
 * 主会话登记的合并请求状态。用 GitHub 模块的读取函数和令牌：`issue` 读状态（草稿、打开、合并、关闭），
 * `checks` 读检查结论。GitHub 剩余请求数偏低时整轮跳过，把额度留给事件送达。
 */
export interface PrPort {
  /** GitHub 模块是否在运行。 */
  available(): boolean;
  /** 最近一次请求返回的剩余请求数；不知道时为 null。 */
  remaining(): Promise<number | null>;
  read(target: string, resource: 'issue' | 'checks'): Promise<unknown>;
  now(): number;
}

const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? value as Record<string, unknown> : {});

/** 把两次读取的结果变成契约里的 `PrFacts`。读取失败的一方传 null，对应字段为 unknown。 */
export function prFactsFrom(url: string, issue: unknown, checks: unknown, at: string): PrFacts {
  let state: PrFacts['state'] = 'unknown';
  if (issue !== null) {
    const pull = record(issue);
    if (pull.merged === true) state = 'merged';
    else if (pull.state === 'closed') state = 'closed';
    else if (pull.state === 'open') state = pull.draft === true ? 'draft' : 'open';
  }
  let result: PrFacts['checks'] = 'unknown';
  if (checks !== null) {
    const ci = record(checks);
    const total = (Array.isArray(ci.checks) ? ci.checks.length : 0) + (Array.isArray(ci.statuses) ? ci.statuses.length : 0);
    const failed = typeof ci.failed === 'number' ? ci.failed : 0;
    const running = typeof ci.running === 'number' ? ci.running : 0;
    result = total === 0 ? 'none' : failed > 0 ? 'failure' : running > 0 ? 'pending' : 'success';
  }
  return { url, state, checks: result, reviewDecision: 'none', at };
}

/** 只认 GitHub 合并请求链接：`https://github.com/<owner>/<repo>/pull/<号>`。 */
export function prTarget(url: string): string | null {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)\/?(?:[?#].*)?$/.exec(url.trim());
  return match ? `${match[1]}/${match[2]}#${match[3]}` : null;
}

export class PrTracker {
  private readonly port: PrPort;
  private readonly minRemaining: number;
  private readonly facts = new Map<string, PrFacts>();
  private running: Promise<'done' | 'skipped'> | null = null;
  private stopped = false;

  constructor(port: PrPort, minRemaining: number) {
    this.port = port;
    this.minRemaining = minRemaining;
  }

  snapshot(): ReadonlyMap<string, PrFacts> {
    return this.facts;
  }

  /** 读一轮。上一轮没结束时返回同一个结果。停止后不再开始。 */
  refresh(urls: readonly string[]): Promise<'done' | 'skipped'> {
    if (this.stopped) return Promise.resolve('skipped');
    this.running ??= this.round(urls).finally(() => { this.running = null; });
    return this.running;
  }

  /** 停止：正在读的一轮在当前请求结束后不再读下一个链接。 */
  stop(): void {
    this.stopped = true;
  }

  private async round(urls: readonly string[]): Promise<'done' | 'skipped'> {
    if (this.stopped || !this.port.available()) return 'skipped';
    const keep = new Set(urls);
    for (const url of [...this.facts.keys()]) if (!keep.has(url)) this.facts.delete(url);
    for (const url of new Set(urls)) {
      if (this.stopped) return 'skipped';
      const target = prTarget(url);
      if (!target) continue;
      const remaining = await this.port.remaining();
      if (remaining !== null && remaining < this.minRemaining) return 'skipped';
      const [issue, checks] = await Promise.all([
        this.port.read(target, 'issue').catch(() => null),
        this.port.read(target, 'checks').catch(() => null),
      ]);
      if (this.stopped) return 'skipped';
      const at = new Date(this.port.now()).toISOString();
      const next = prFactsFrom(url, issue, checks, at);
      const previous = this.facts.get(url);
      // 两次都读失败时保留上次的结果。
      this.facts.set(url, issue === null && checks === null && previous ? previous : next);
    }
    return 'done';
  }
}
