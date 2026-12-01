import type { PluginHostProps } from '@getpaseo/plugin/client';
import type { SessionState, Tone } from '../../shared/task-overview.ts';

/** 任务概览界面的颜色和文字工具。颜色全部取自宿主主题 `theme.colors`。 */

export type Colors = PluginHostProps['theme']['colors'];
export type LineTone = 'danger' | 'warn' | 'wait' | 'run' | 'todo';

export function toneColor(colors: Colors, tone: Tone | LineTone | 'good' | 'bad' | 'info'): string {
  switch (tone) {
    case 'danger':
    case 'bad':
      return colors.statusDanger;
    case 'warn':
      return colors.statusWarning;
    case 'accent':
    case 'run':
    case 'info':
      return colors.accent;
    case 'done':
    case 'good':
      return colors.statusSuccess;
    default:
      return colors.foregroundMuted;
  }
}

/** 主题色加透明度，用作淡底色。颜色不是 #rgb 或 #rrggbb 时退回 `fallback`。 */
export function tint(color: string, alpha: number, fallback: string): string {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim())?.[1];
  if (!hex) return fallback;
  const full = hex.length === 3 ? hex.split('').map(ch => ch + ch).join('') : hex;
  const value = Number.parseInt(full, 16);
  return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
}

export function sessionStateColor(colors: Colors, state: SessionState): string {
  switch (state) {
    case 'running':
      return colors.accent;
    case 'waiting':
    case 'stuck':
      return colors.statusWarning;
    case 'error':
      return colors.statusDanger;
    default:
      return colors.foregroundMuted;
  }
}

export function ago(iso: string | null, now: number): string {
  if (!iso) return '—';
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return '—';
  const seconds = Math.max(0, Math.round((now - time) / 1000));
  if (seconds < 60) return `${seconds} 秒前`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
  return `${Math.floor(seconds / 86400)} 天前`;
}

/** 事件时间：今天的写“时:分”，更早的写“月-日 时:分”。 */
export function clock(iso: string, now: number): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (value: number) => String(value).padStart(2, '0');
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return new Date(now).toDateString() === date.toDateString() ? time : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
}

export function tokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value % 1_000_000 ? 1 : 0)}M`;
  return `${Math.round(value / 1000)}K`;
}

export const PR_STATE_LABELS = { draft: '草稿', open: '待合并', merged: '已合并', closed: '已关闭', unknown: '状态未知' } as const;
export const PR_CHECK_LABELS = { pending: '检查进行中', success: '检查通过', failure: '检查失败', none: '没有检查', unknown: '检查未知' } as const;
export const PHASE_STATUS_LABELS = { pending: '未开始', active: '进行中', done: '完成', blocked: '被阻塞', skipped: '跳过' } as const;
export const HOST_STATE_LABELS = { ok: '正常', partial: '用了缓存', offline: '连不上', 'old-plugin': '插件太旧' } as const;
