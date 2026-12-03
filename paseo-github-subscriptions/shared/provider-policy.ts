import type { Preferences, ProviderPolicy } from './model.ts';

/**
 * 会话忙时的送达策略：先查账号名（如 `claude-3`），再查账号家族（`claude`）。
 * 默认本轮结束后送达。旧设置 interrupt 按 queue 处理，避免打断命令。
 * @param policies 用户设置的策略。
 * @param provider 会话的账号名。
 * @returns 生效的策略。
 */
export function providerPolicy(policies: Preferences['providerPolicies'], provider: string): Exclude<ProviderPolicy, 'interrupt'> {
  const family = provider.split('-')[0];
  return (policies[provider] ?? policies[family]) === 'skip' ? 'skip' : 'queue';
}
