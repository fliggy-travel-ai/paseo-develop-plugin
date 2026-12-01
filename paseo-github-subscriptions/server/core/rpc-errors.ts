/**
 * 判断插件 RPC 错误是否表示“对方没有这个方法”（对方插件版本旧，或对应模块没有运行）。
 * 超时、离线、断线不算：这些情况结果未知，调用方另行处理。
 * 放在独立的小模块里，问答模块和任务概览共用，任务概览不必引入问答运行时。
 */
export function isMissingRpcMethodError(error: unknown): boolean {
  if (error && typeof error === 'object' && error.constructor?.name === 'DeadlineError') return false;
  const msg = error instanceof Error ? error.message : String(error ?? '');
  if (/(?:timeout|timed out|超时|offline|离线|disconnected|transport|socket|connection|not connected|closed)/i.test(msg)) {
    return false;
  }
  return /does not contribute RPC|method not found|unknown (?:plugin )?(?:rpc|method)|no handler|unregistered|未知调用|未知接口|未注册|未实现/i.test(msg);
}
