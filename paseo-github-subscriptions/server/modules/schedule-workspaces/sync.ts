export interface ScheduleAgent {
  workspaceId?: string | null;
  archivedAt?: string | null;
  labels?: Record<string, string>;
}

export type ScheduleCadence =
  | { type: 'cron'; expression: string; timezone?: string }
  | { type: 'every'; everyMs: number };

export type ScheduleFrequencyPrefix = '【每日】' | '【每周】' | '【每月】';

export interface ScheduleWorkspacePort {
  schedule(id: string): Promise<{ name: string | null; cadence?: ScheduleCadence | null; target: { type: string } } | null>;
  workspace(id: string): Promise<{ name?: string | null; title?: string | null; archivedAt?: string | null; pinnedAt?: string | null } | null>;
  rename(id: string, title: string): Promise<unknown>;
  pin(id: string): Promise<unknown>;
}

const KNOWN_FREQUENCY_PREFIX = /^(?:【(?:每日|每周|每月)】\s*)+/;
const WEEKDAY_TOKEN = /^(?:[0-7]|sun|mon|tue|wed|thu|fri|sat)$/;

function isSpecificNumericList(field: string, min: number, max: number): boolean {
  const parts = field.split(',');
  return parts.length > 0 && parts.every(part => {
    if (!/^\d{1,2}$/.test(part)) return false;
    const value = Number(part);
    return value >= min && value <= max;
  });
}

function isWildcardDay(field: string): boolean {
  return field === '*' || field === '*/1';
}

/** 按 cron 表达式识别固定周期前缀；无法识别时返回 null，由调用方保留原名。 */
export function scheduleCadencePrefix(cadence?: ScheduleCadence | null): ScheduleFrequencyPrefix | null {
  if (!cadence || cadence.type !== 'cron') return null;
  const expression = cadence.expression.trim().toLowerCase();
  if (expression === '@daily' || expression === '@midnight') return '【每日】';
  if (expression === '@weekly') return '【每周】';
  if (expression === '@monthly') return '【每月】';
  const fields = expression.split(/\s+/);
  if (fields.length !== 5) return null;
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [string, string, string, string, string];
  if (!isSpecificNumericList(minute, 0, 59) || !isSpecificNumericList(hour, 0, 23)) return null;
  if (month !== '*') return null;
  if (isWildcardDay(dayOfMonth) && dayOfWeek === '*') return '【每日】';
  if (dayOfMonth === '*' && WEEKDAY_TOKEN.test(dayOfWeek)) return '【每周】';
  if (dayOfWeek === '*' && isSpecificNumericList(dayOfMonth, 1, 31) && !dayOfMonth.includes(',')) return '【每月】';
  return null;
}

export function formatScheduleWorkspaceTitle(name: string | null | undefined, cadence?: ScheduleCadence | null): string | null {
  const trimmed = name?.trim();
  if (!trimmed) return null;
  const prefix = scheduleCadencePrefix(cadence);
  if (!prefix) return trimmed;
  const stripped = trimmed.replace(KNOWN_FREQUENCY_PREFIX, '').trim();
  return stripped ? `${prefix}${stripped}` : null;
}

export function scheduledWorkspace(agent: ScheduleAgent) {
  const scheduleId = agent.labels?.['paseo.schedule-id'];
  if (!scheduleId || !agent.workspaceId || agent.archivedAt || agent.labels?.['paseo.parent-agent-id']) return null;
  return { scheduleId, workspaceId: agent.workspaceId };
}

export async function syncScheduleWorkspace(port: ScheduleWorkspacePort, agent: ScheduleAgent): Promise<boolean> {
  const target = scheduledWorkspace(agent);
  if (!target) return false;
  const schedule = await port.schedule(target.scheduleId);
  if (!schedule || schedule.target.type !== 'new-agent') return false;
  const title = formatScheduleWorkspaceTitle(schedule.name, schedule.cadence);
  if (!title) return false;
  const workspace = await port.workspace(target.workspaceId);
  if (!workspace || workspace.archivedAt) return false;
  if ((workspace.title ?? workspace.name) !== title) await port.rename(target.workspaceId, title);
  if (!workspace.pinnedAt) await port.pin(target.workspaceId);
  return true;
}
