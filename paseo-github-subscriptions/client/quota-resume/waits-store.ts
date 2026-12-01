import type { PluginClientContext } from '@getpaseo/plugin/client';
import { quotaSetAutoResume, quotaWaitStatus, quotaWaits, type QuotaWait } from '../../shared/claude-accounts.ts';

const POLL_INTERVAL_MS = 15_000;
/** 连续读不到状态的次数达到此值时清空，标签随之消失；偶发失败保留上次结果，避免标签闪烁。 */
const MAX_FAILURES = 3;

export interface QuotaWaitsState {
  readonly waits: ReadonlyMap<string, QuotaWait>;
  readonly loaded: boolean;
  readonly error: string | null;
}

export type QuotaWaitsStore = ReturnType<typeof createQuotaWaitsStore>;

function message(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error || '读取失败');
}

/** 轮询服务端的额度等待状态。标签和弹出层共用；勾选框改动后立即刷新。 */
export function createQuotaWaitsStore(client: Pick<PluginClientContext, 'rpc'>, options?: { pollIntervalMs?: number }) {
  let state: QuotaWaitsState = { waits: new Map(), loaded: false, error: null };
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;
  let failures = 0;
  // 勾选框保存期间开始的轮询，不能用旧值覆盖刚改的选择。
  let toggles = 0;

  const set = (next: QuotaWaitsState) => {
    if (disposed) return;
    state = next;
    for (const listener of [...listeners]) listener();
  };

  const keepToggled = (incoming: QuotaWait, seen: number): QuotaWait => {
    const current = state.waits.get(incoming.agentId);
    return seen !== toggles && current ? { ...incoming, autoResume: current.autoResume } : incoming;
  };

  const refresh = async () => {
    if (disposed) return;
    const seen = toggles;
    try {
      const result = await client.rpc(quotaWaits, {});
      failures = 0;
      set({ waits: new Map(result.waits.map(wait => [wait.agentId, keepToggled(wait, seen)])), loaded: true, error: null });
    } catch (error) {
      failures += 1;
      set(failures >= MAX_FAILURES ? { waits: new Map(), loaded: true, error: message(error) } : { ...state, error: message(error) });
    }
  };

  const refreshAgent = async (agentId: string) => {
    if (disposed) return;
    const seen = toggles;
    const result = await client.rpc(quotaWaitStatus, { agentId });
    const waits = new Map(state.waits);
    if (result.wait) waits.set(agentId, keepToggled(result.wait, seen));
    else waits.delete(agentId);
    set({ ...state, waits, error: null });
  };

  /** 保存会话选择，返回服务端确认后的值。失败时抛出，界面恢复原值。 */
  const setAutoResume = async (agentId: string, enabled: boolean): Promise<boolean> => {
    toggles += 1;
    try {
      const result = await client.rpc(quotaSetAutoResume, { agentId, enabled });
      const current = state.waits.get(agentId);
      if (current) set({ ...state, waits: new Map(state.waits).set(agentId, { ...current, autoResume: result.enabled }) });
      return result.enabled;
    } finally {
      toggles += 1;
      void refreshAgent(agentId).catch(() => {});
    }
  };

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    refresh,
    refreshAgent,
    setAutoResume,
    start() {
      if (disposed || timer) return;
      void refresh();
      timer = setInterval(() => void refresh(), options?.pollIntervalMs ?? POLL_INTERVAL_MS);
    },
    dispose() {
      disposed = true;
      if (timer) { clearInterval(timer); timer = null; }
      listeners.clear();
    },
  };
}
