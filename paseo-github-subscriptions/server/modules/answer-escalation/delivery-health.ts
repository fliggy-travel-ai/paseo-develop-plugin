/** 同一 webhook 连续投递失败达到这个次数时，在模块快照的 error 中告警。 */
export const DELIVERY_ALERT_THRESHOLD = 3;

/** 一次投递失败的原因：HTTP 状态码，或没有拿到响应（网络错误、超时）。 */
export type DeliveryFailure = { httpStatus: number } | { network: true };

export function deliveryFailureOf(error: unknown): DeliveryFailure {
  const status = (error as { httpStatus?: unknown } | null)?.httpStatus;
  return typeof status === 'number' ? { httpStatus: status } : { network: true };
}

/**
 * 升级通知 webhook 的连续投递失败计数。只放在内存中：重载时引擎丢弃启动前的积压，
 * 问题还在时新事件会很快再次达到阈值。webhook 用凭据指纹区分，指纹变化时重新计数。
 * 告警文案和日志只写次数和状态码，不写地址、鉴权头和事件内容。
 */
export class DeliveryHealth {
  private fingerprint: string | null = null;
  private count = 0;
  private last: DeliveryFailure | null = null;
  private readonly threshold: number;
  private readonly log: (line: string) => void;

  constructor(log: (line: string) => void, threshold = DELIVERY_ALERT_THRESHOLD) {
    this.log = log;
    this.threshold = threshold;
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
    if ('httpStatus' in this.last && (this.last.httpStatus === 401 || this.last.httpStatus === 403))
      return `Webhook 鉴权被拒绝（HTTP ${this.last.httpStatus}），已连续 ${n} 次投递失败，请在升级通知中更换鉴权信息`;
    const reason = 'httpStatus' in this.last ? `HTTP ${this.last.httpStatus}` : '网络错误';
    return `Webhook 已连续 ${n} 次投递失败（最近一次：${reason}）`;
  }
}
