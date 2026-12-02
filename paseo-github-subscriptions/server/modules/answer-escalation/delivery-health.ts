/** 同一投递目标连续投递失败达到这个次数时，在模块快照的 error 中告警。 */
export const DELIVERY_ALERT_THRESHOLD = 3;

/**
 * 一次投递失败的原因。webhook：HTTP 状态码，或没有拿到响应（网络错误、超时），或读不到凭据。
 * 幕僚长会话：找不到目标会话，或发送失败（连不上目标主机、发送报错）。
 * 升级通知自己不把读不到凭据算作投递失败；收尾、容量和换号通知没有其他提示，算作投递失败。
 */
export type DeliveryFailure = { httpStatus: number } | { network: true } | { agent: AgentFailure } | { credentials: true };
export type AgentFailure = 'target-missing' | 'send-failed';
const AGENT_FAILURE_TEXT: Record<AgentFailure, string> = { 'target-missing': '找不到幕僚长会话', 'send-failed': '发给幕僚长会话失败' };

export function deliveryFailureOf(error: unknown): DeliveryFailure {
  const agent = (error as { agentFailure?: unknown } | null)?.agentFailure;
  if (agent === 'target-missing' || agent === 'send-failed') return { agent };
  const status = (error as { httpStatus?: unknown } | null)?.httpStatus;
  return typeof status === 'number' ? { httpStatus: status } : { network: true };
}

/**
 * 对外通知的连续投递失败计数。升级通知、收尾通知、容量和换号通知各用一个。只放在内存中：重载时引擎丢弃启动前的积压，
 * 问题还在时新事件会很快再次达到阈值。投递目标用指纹区分（webhook 用凭据指纹，幕僚长会话用目标主机），
 * 指纹变化时重新计数。
 * 告警文案和日志只写通知名称、次数和状态码，不写地址、鉴权头和事件内容。
 */
export class DeliveryHealth {
  private fingerprint: string | null = null;
  private count = 0;
  private last: DeliveryFailure | null = null;
  private readonly threshold: number;
  private readonly log: (line: string) => void;
  private readonly subject: string;

  /** subject 是告警中的通知名称，例如“收尾通知”。升级通知沿用原文案。 */
  constructor(log: (line: string) => void, threshold = DELIVERY_ALERT_THRESHOLD, subject = '升级通知') {
    this.log = log;
    this.threshold = threshold;
    this.subject = subject;
  }

  /** 记一次投递失败。第一次达到阈值时写一行日志，之后不再每次写。 */
  failed(fingerprint: string, failure: DeliveryFailure) {
    if (this.fingerprint !== fingerprint) { this.fingerprint = fingerprint; this.count = 0; }
    this.count++;
    this.last = failure;
    if (this.count === this.threshold) this.log(this.alert()!);
  }

  /** 投递成功、测试通知成功或更换了 webhook：清除计数和告警。 */
  clear() {
    this.fingerprint = null;
    this.count = 0;
    this.last = null;
  }

  /** 达到阈值时的告警文案；没有达到返回 null。 */
  alert(): string | null {
    if (this.count < this.threshold || !this.last) return null;
    const n = this.count;
    const webhook = this.subject === '升级通知' ? 'Webhook' : `${this.subject}的 Webhook`;
    if ('agent' in this.last) return `${this.subject}已连续 ${n} 次投递失败（最近一次：${AGENT_FAILURE_TEXT[this.last.agent]}）`;
    if ('credentials' in this.last) return `${webhook} 凭据读取失败，已连续 ${n} 次投递失败，请在升级通知中检查 Webhook 设置`;
    if ('httpStatus' in this.last && (this.last.httpStatus === 401 || this.last.httpStatus === 403))
      return `${webhook} 鉴权被拒绝（HTTP ${this.last.httpStatus}），已连续 ${n} 次投递失败，请在升级通知中更换鉴权信息`;
    const reason = 'httpStatus' in this.last ? `HTTP ${this.last.httpStatus}` : '网络错误';
    return `${webhook} 已连续 ${n} 次投递失败（最近一次：${reason}）`;
  }
}
