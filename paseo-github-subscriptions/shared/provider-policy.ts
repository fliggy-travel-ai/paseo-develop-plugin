import type { Preferences, ProviderPolicy } from './model.ts';

/**
 * 会话忙时的送达策略：先查账号名（如 `claude-3`），再查账号家族（`claude`）。
 * Codex 的 interrupt 设置允许在工具调用之间补送，具体账号由服务端实测名单决定。
 * @param policies 用户设置的策略。
 * @param provider 会话的账号名。
 * @returns 生效的策略。
 */
export function providerPolicy(policies: Preferences['providerPolicies'], provider: string): ProviderPolicy {
  const family = provider.split('-')[0];
  const policy = policies[provider] ?? policies[family];
  if (policy === 'skip' || policy === 'queue') return policy;
  return family === 'codex' ? 'interrupt' : 'queue';
}
