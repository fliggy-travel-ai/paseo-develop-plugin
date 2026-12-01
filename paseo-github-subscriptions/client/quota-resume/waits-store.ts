import type { PluginClientContext } from '@getpaseo/plugin/client';
import type { z } from 'zod';
import { quotaRetryStatus, quotaSetAutoResume, quotaWaitStatus, quotaWaits, type QuotaWait } from '../../shared/claude-accounts.ts';

const POLL_INTERVAL_MS = 15_000;
/** 连续读不到状态的次数达到此值时清空，标签随之消失；偶发失败保留上次结果，避免标签闪烁。 */
const MAX_FAILURES = 3;

export interface QuotaWaitsState {
  readonly waits: ReadonlyMap<string, QuotaWait>;
  /** 会话的「额度恢复后自动继续」选择。标签、弹出层和聊天卡片都读这里，任一处切换后其他处立即更新。 */
  readonly choices: ReadonlyMap<string, boolean>;
  readonly loaded: boolean;
  readonly error: string | null;
}

export type QuotaWaitsStore = ReturnType<typeof createQuotaWaitsStore>;
export type QuotaCardInput = z.input<typeof quotaRetryStatus.input>;

function message(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error || '读取失败');
}

/**
 * 额度等待状态和自动继续选择的客户端共享状态。标签、弹出层和聊天卡片共用一份。
 *
 * 每个请求在开始时取一个递增序号，只采用最新一次的结果：
 * - 会话的等待状态：比这个会话已采用的结果（全量轮询或单会话读取）更早开始的请求，结果不采用。
 * - 自动继续选择：保存期间，或在最近一次保存完成前开始的读取，不覆盖选择。
 * 全量轮询不重叠：上一次没结束时，新的调用等同一次结果。
 */
export function createQuotaWaitsStore(client: Pick<PluginClientContext, 'rpc'>, options?: { pollIntervalMs?: number }) {
  let state: QuotaWaitsState = { waits: new Map(), choices: new Map(), loaded: false, error: null };
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;
  let failures = 0;
  let seq = 0;
  /** 最近一次采用的全量轮询的序号。 */
  let fullSeq = 0;
  /** 比最近一次全量轮询更新的单会话读取的序号。 */
  const agentSeq = new Map<string, number>();
  /** 每个会话最近一次采用的选择的序号（读取或保存完成）。 */
  const choiceSeq = new Map<string, number>();
  /** 每个会话正在保存的次数。 */
  const saving = new Map<string, number>();
  /** 正在显示的聊天卡片数，按会话计。有卡片的会话不在等额度时也保留选择。 */
  const retained = new Map<string, number>();
  let polling: Promise<void> | null = null;

  const set = (next: QuotaWaitsState) => {
    if (disposed) return;
    state = next;
    for (const listener of [...listeners]) listener();
  };

  /** 读取结果中的选择能否采用：没有在保存，且读取晚于最近一次采用的选择开始。 */
  const choiceFresh = (agentId: string, mine: number) => !saving.get(agentId) && mine > (choiceSeq.get(agentId) ?? 0);

  const putChoice = (waits: Map<string, QuotaWait>, choices: Map<string, boolean>, agentId: string, value: boolean) => {
    choices.set(agentId, value);
    const wait = waits.get(agentId);
    if (wait && wait.autoResume !== value) waits.set(agentId, { ...wait, autoResume: value });
  };

  const dropChoice = (choices: Map<string, boolean>, agentId: string) => {
    if (retained.has(agentId) || saving.get(agentId)) return;
    choices.delete(agentId);
    choiceSeq.delete(agentId);
  };

  /** 采用读到的等待状态；选择不能采用时保留当前选择。 */
  const putWait = (waits: Map<string, QuotaWait>, choices: Map<string, boolean>, wait: QuotaWait, mine: number) => {
    const current = choices.get(wait.agentId);
    if (choiceFresh(wait.agentId, mine) || current === undefined) {
      waits.set(wait.agentId, wait);
      choices.set(wait.agentId, wait.autoResume);
      choiceSeq.set(wait.agentId, mine);
    } else {
      waits.set(wait.agentId, { ...wait, autoResume: current });
    }
  };

  const poll = async () => {
    const mine = ++seq;
    try {
      const result = await client.rpc(quotaWaits, {});
      if (disposed || mine <= fullSeq) return;
      failures = 0;
      fullSeq = mine;
      const incoming = new Map(result.waits.map(wait => [wait.agentId, wait]));
      const waits = new Map<string, QuotaWait>();
      const choices = new Map(state.choices);
      for (const agentId of new Set([...state.waits.keys(), ...incoming.keys()])) {
        if ((agentSeq.get(agentId) ?? 0) > mine) {
          // 轮询开始后，单会话读取已返回更新的结果。
          const current = state.waits.get(agentId);
          if (current) waits.set(agentId, current);
          continue;
        }
        agentSeq.delete(agentId);
        const wait = incoming.get(agentId);
        if (wait) putWait(waits, choices, wait, mine);
        else dropChoice(choices, agentId);
      }
      set({ waits, choices, loaded: true, error: null });
    } catch (error) {
      if (disposed) return;
      failures += 1;
      if (failures < MAX_FAILURES) { set({ ...state, error: message(error) }); return; }
      const choices = new Map(state.choices);
      for (const agentId of state.waits.keys()) dropChoice(choices, agentId);
      set({ waits: new Map(), choices, loaded: true, error: message(error) });
    }
  };

  /** 全量读取所有在等额度的会话。上一次没结束时不另发请求。 */
  const refresh = (): Promise<void> => {
    if (disposed) return Promise.resolve();
    polling ??= poll().finally(() => { polling = null; });
    return polling;
  };

  /** 读取单个会话的等待状态。失败时抛出，状态不变。 */
  const refreshAgent = async (agentId: string) => {
    if (disposed) return;
    const mine = ++seq;
    const result = await client.rpc(quotaWaitStatus, { agentId });
    if (disposed || mine <= Math.max(fullSeq, agentSeq.get(agentId) ?? 0)) return;
    agentSeq.set(agentId, mine);
    const waits = new Map(state.waits);
    const choices = new Map(state.choices);
    if (result.wait) putWait(waits, choices, result.wait, mine);
    else { waits.delete(agentId); dropChoice(choices, agentId); }
    set({ ...state, waits, choices, error: null });
  };

  /** 聊天卡片读取自己的状态，返回卡片的继续时间；读到的选择写进共享状态。失败时抛出。 */
  const readCard = async (input: QuotaCardInput): Promise<number | null> => {
    const mine = ++seq;
    const status = await client.rpc(quotaRetryStatus, input);
    if (!disposed && choiceFresh(input.agentId, mine)) {
      const waits = new Map(state.waits);
      const choices = new Map(state.choices);
      putChoice(waits, choices, input.agentId, status.enabled);
      choiceSeq.set(input.agentId, mine);
      set({ ...state, waits, choices });
    }
    return status.retryAt;
  };

  /** 聊天卡片显示期间保留这个会话的选择。返回释放函数。 */
  const retain = (agentId: string) => {
    retained.set(agentId, (retained.get(agentId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (retained.get(agentId) ?? 1) - 1;
      if (left > 0) { retained.set(agentId, left); return; }
      retained.delete(agentId);
      if (disposed || state.waits.has(agentId) || !state.choices.has(agentId)) return;
      const choices = new Map(state.choices);
      dropChoice(choices, agentId);
      set({ ...state, choices });
    };
  };

  /**
   * 保存会话选择。保存期间各处先显示新值；成功后采用服务端确认的值，失败时恢复原值并抛出。
   * 结束后读一次这个会话的等待状态。
   */
  const setAutoResume = async (agentId: string, enabled: boolean): Promise<boolean> => {
    const previous = state.choices.get(agentId) ?? state.waits.get(agentId)?.autoResume;
    const apply = (value: boolean | undefined) => {
      const waits = new Map(state.waits);
      const choices = new Map(state.choices);
      if (value === undefined) choices.delete(agentId);
      else putChoice(waits, choices, agentId, value);
      set({ ...state, waits, choices });
    };
    saving.set(agentId, (saving.get(agentId) ?? 0) + 1);
    apply(enabled);
    try {
      const result = await client.rpc(quotaSetAutoResume, { agentId, enabled });
      choiceSeq.set(agentId, ++seq);
      apply(result.enabled);
      return result.enabled;
    } catch (error) {
      choiceSeq.set(agentId, ++seq);
      apply(previous);
      throw error;
    } finally {
      const left = (saving.get(agentId) ?? 1) - 1;
      if (left > 0) saving.set(agentId, left); else saving.delete(agentId);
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
    readCard,
    retain,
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
