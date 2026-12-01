export interface QuotaWindow {
  id: string;
  /** 展示名，例如 7d、5h。额度来源把最紧的窗口改名为 effective，展示名保留原窗口。 */
  label?: string;
  remainingPct: number;
}

export interface AccountQuota {
  kind?: string;
  error?: string;
  upstream?: { error?: string };
  allocationHint?: 'normal' | 'unknown' | 'avoid';
  windows?: readonly QuotaWindow[];
  payableCredit?: boolean;
}

export function allocationHint(windows: readonly QuotaWindow[], pooled: boolean, payableCredit: boolean) {
  if (payableCredit) return 'normal';
  if (windows.length === 0) return 'unknown';
  const exhausted = (window: QuotaWindow) => window.remainingPct <= 0;
  return (pooled ? windows.every(exhausted) : windows.some(exhausted)) ? 'avoid' : 'normal';
}

export type AntigravityModelFamily = 'gemini' | '3p';

/** 识别 Antigravity 额度窗口归属的模型族（Gemini 或第三方 Claude/GPT）。 */
export function antigravityWindowFamily(window: Pick<QuotaWindow, 'id' | 'label'>): AntigravityModelFamily | null {
  const id = window.id.trim().toLowerCase();
  if (/^gemini(?:$|-)/.test(id)) return 'gemini';
  if (/^3p(?:$|-)/.test(id)) return '3p';
  const text = `${window.id} ${window.label ?? ''}`.toLowerCase();
  if (text.includes('gemini')) return 'gemini';
  if (text.includes('claude') || text.includes('gpt') || /\b3p\b/.test(text)) return '3p';
  return null;
}

/** 根据请求的模型 ID 识别对应的 Antigravity 模型族；未指定或无法识别时返回 null。 */
export function antigravityModelFamily(model?: string): AntigravityModelFamily | null {
  const normalized = model?.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized.startsWith('gemini') || normalized.includes('orchestrator')) return 'gemini';
  if (normalized.startsWith('claude') || normalized.startsWith('gpt')) return '3p';
  return null;
}

/**
 * 按模型族汇总 Antigravity 额度：
 * - 指定了模型且存在对应模型族窗口时，只检查该模型族内的窗口（任一 <=0% 即 avoid）；
 * - 未指定模型或未匹配到对应族窗口时，各模型族组内任一 <=0% 判组耗尽，全部非空组都耗尽才判 avoid。
 */
export function antigravityQuotaSummary(
  windows: readonly QuotaWindow[],
  payableCredit: boolean,
  model?: string,
): { windows: readonly QuotaWindow[]; allocationHint: 'normal' | 'unknown' | 'avoid' } {
  if (payableCredit) return { windows, allocationHint: 'normal' };
  if (windows.length === 0) return { windows, allocationHint: 'unknown' };

  const requested = antigravityModelFamily(model);
  if (requested !== null) {
    const matched = windows.filter(window => antigravityWindowFamily(window) === requested);
    if (matched.length > 0) {
      return {
        windows: matched,
        allocationHint: matched.some(window => window.remainingPct <= 0) ? 'avoid' : 'normal',
      };
    }
  }

  const groups = new Map<AntigravityModelFamily | 'other', QuotaWindow[]>();
  for (const window of windows) {
    const family = antigravityWindowFamily(window) ?? 'other';
    const bucket = groups.get(family) ?? [];
    bucket.push(window);
    groups.set(family, bucket);
  }
  const hasKnownFamily = groups.has('gemini') || groups.has('3p');
  if (!hasKnownFamily) {
    return {
      windows,
      allocationHint: windows.some(window => window.remainingPct <= 0) ? 'avoid' : 'normal',
    };
  }
  const allExhausted = [...groups.values()].every(bucket => bucket.some(window => window.remainingPct <= 0));
  return { windows, allocationHint: allExhausted ? 'avoid' : 'normal' };
}

function describe(window: QuotaWindow): string {
  const label = [window.label, window.id].find(value => value && /^[\w .:()-]{1,40}$/.test(value.trim()));
  return `${label?.trim() ?? '额度'} 窗口剩余 ${window.remainingPct}%`;
}

/** 拒绝创建的问题：账号报错、代理上游报错、登录失效或额度已耗尽。 */
export function quotaProblems(account: AccountQuota | undefined): string[] {
  if (!account) return [];
  const problems: string[] = [];
  if (account.error) problems.push(account.error);
  if (account.upstream?.error) problems.push(account.upstream.error);
  if (account.allocationHint === 'avoid') {
    problems.push('额度已耗尽（allocationHint avoid）');
    for (const window of account.windows ?? []) if (window.remainingPct <= 0) problems.push(describe(window));
  }
  return problems;
}

/** 只警告不拒绝：适用窗口低于阈值但还没用完。Cursor、Antigravity 和有付费余额的账号跳过阈值。 */
export function quotaWarnings(account: AccountQuota | undefined, floor: number): string[] {
  if (!account || account.allocationHint === 'avoid') return [];
  if (account.kind === 'cursor' || account.kind === 'antigravity' || account.payableCredit) return [];
  return (account.windows ?? []).filter(window => window.remainingPct < floor).map(describe);
}

/** 可推荐的备选账号：额度已确认、没有拒绝问题，也没有低于阈值的窗口。 */
export function quotaUsable(account: AccountQuota | undefined, floor: number): boolean {
  return account?.allocationHint === 'normal' && quotaProblems(account).length === 0 && quotaWarnings(account, floor).length === 0;
}

/** 未读到可判定的额度：没有拒绝问题，也没有明确可用或耗尽结论。 */
export function quotaUnknown(account: AccountQuota | undefined): boolean {
  if (!account) return true;
  return quotaProblems(account).length === 0 && (!account.allocationHint || account.allocationHint === 'unknown');
}
