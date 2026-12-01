import type { QuotaWait } from '../../shared/claude-accounts.ts';

/** 卡片和弹出层用的倒计时，精确到秒，例如“2小时 05分 09秒”。 */
export function countdown(milliseconds: number): string {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return `${hours}小时 ${String(minutes).padStart(2, '0')}分 ${String(remainder).padStart(2, '0')}秒`;
}

/** 标签用的剩余时间，精确到分钟并向上取整，例如“2小时05分”“3分”。 */
function shortDuration(milliseconds: number): string {
  const minutes = Math.max(1, Math.ceil(milliseconds / 60_000));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return hours > 0 ? `${hours}小时${String(rest).padStart(2, '0')}分` : `${rest}分`;
}

/** 输入框上方标签的文字。 */
export function quotaPillLabel(wait: QuotaWait, now: number): string {
  const left = wait.retryAt !== null && wait.retryAt > now ? shortDuration(wait.retryAt - now) : null;
  if (wait.phase === 'recovered') return wait.autoResume ? '额度 · 正在继续' : '额度 · 已恢复，未开自动继续';
  if (!wait.autoResume) return '额度 · 未开自动继续';
  if (wait.phase === 'resuming') return '额度 · 正在继续';
  // 只有消息原文中的重置时间，还没排上继续任务，不能确认会继续。
  if (wait.phase === 'estimated' && left) return `额度 · 预计 ${left}后恢复`;
  if (wait.phase === 'waiting' && left) return `额度 · ${left}后继续`;
  return '额度 · 等待恢复';
}

/** 弹出层中开关下方的说明。 */
export function quotaWaitHint(wait: QuotaWait, now: number): string {
  const until = wait.retryAt !== null && wait.retryAt > now ? countdown(wait.retryAt - now) : null;
  if (wait.phase === 'recovered') {
    return wait.autoResume ? '额度已恢复，30 秒内检查会话并继续' : '额度已恢复。开启后 30 秒内检查会话并继续；也可以直接发消息';
  }
  if (!wait.autoResume) return until ? `已关闭，这个会话不会自动继续。额度预计 ${until}后恢复` : '已关闭，这个会话不会自动继续';
  if (wait.phase === 'resuming') return '额度已恢复，正在检查会话，准备继续';
  if (wait.phase === 'estimated' && until) return `额度预计 ${until}后恢复（按消息中的时间估算）。确认恢复时间后再安排继续`;
  if (until) return `预计 ${until}后检查并继续`;
  return '还没确认额度恢复时间，恢复后检查会话并继续';
}
