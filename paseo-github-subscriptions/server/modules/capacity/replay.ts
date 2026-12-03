import { capacityReplaySchema, type CapacityReplay } from '../../../shared/capacity-replay.ts';
import type { Input, Report } from './model.ts';
import type { estimateCapacity, StageCapacity } from './stage-model.ts';

export type StageInput = Omit<Parameters<typeof estimateCapacity>[0], 'account' | 'now'>;

function aliases(prefix: string) {
  const entries = new Map<string, string>();
  return (value: string) => {
    const alias = entries.get(value) ?? `${prefix}-${entries.size + 1}`;
    entries.set(value, alias);
    return alias;
  };
}

function timestamp(value?: string | null) {
  const time = Date.parse(value ?? '');
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function plan(label?: string | null) {
  const text = label?.trim() ?? '';
  if (/^pro\b/i.test(text)) return 'Pro';
  if (!/^max\b/i.test(text)) return null;
  const multiplier = /^max\s*(\d+)x\b/i.exec(text)?.[1];
  return multiplier ? `Max ${multiplier}x` : 'Max';
}

function quota(report?: Report['report']) {
  if (!report) return undefined;
  return {
    status: report.status === 'available' ? 'available' : 'unavailable',
    planLabel: plan(report.planLabel),
    windows: report.windows?.flatMap(({ id, remainingPct, usedPct, resetsAt }) => id === 'five_hour' || id === 'weekly'
      ? [{ id, remainingPct, usedPct, resetsAt: timestamp(resetsAt) }]
      : []),
  };
}

function sessionStatus(status: string) {
  switch (status) {
    case 'running': case 'initializing': case 'idle': case 'error': case 'completed': case 'closed': return status;
    default: return 'other';
  }
}

type LegacyRow = { key: string; input: Input; canAdd: number };
type StageRow = { input: StageInput; result: StageCapacity };

export function exportCapacityInput(snapshot: Pick<CapacityReplay, 'generatedAt' | 'algorithm' | 'comparison'>,
  legacyRows: LegacyRow[], stageRows: StageRow[] = []): CapacityReplay {
  const providerAlias = aliases('provider');
  const accountAlias = aliases('account');
  const sessionAlias = aliases('session');
  const hostAlias = aliases('host');
  const rows = legacyRows.map(({ key, input, canAdd }, index) => {
    const { provider, configuredTier, warmup, agents, now, liveMaxAgeMinutes, paceEnabled, excluded, report } = input;
    const stage = stageRows[index];
    const account = accountAlias(key);
    return {
      account,
      legacy: { provider: providerAlias(provider), configuredTier, warmup, now, liveMaxAgeMinutes, paceEnabled, excluded,
        agents: agents.map(({ id, status }) => ({ id: sessionAlias(id), status: sessionStatus(status) })),
        report: report && {
          fetchedAt: timestamp(report.fetchedAt) ?? undefined, report: quota(report.report),
          lastSuccessful: report.lastSuccessful ? { report: quota(report.lastSuccessful.report) } : undefined,
        },
      },
      stage: stage ? {
        sessions: stage.input.sessions.map(({ id, hostId, provider, role, stage, status }) => ({
          id: sessionAlias(id), hostId: hostAlias(hostId), provider: providerAlias(provider), role, stage, status: sessionStatus(status),
        })),
        missingPeer: stage.input.missingPeer, calibration: stage.input.calibration, lifetimes: stage.input.lifetimes,
        short: stage.input.short?.map(({ at, window }) => ({ at, window: { remainingPct: window.remainingPct, resetsAt: timestamp(window.resetsAt) } })),
        week: stage.input.week?.map(({ at, window }) => ({ at, window: { remainingPct: window.remainingPct, resetsAt: timestamp(window.resetsAt) } })),
      } : null,
      baseline: { legacy: canAdd, stage: stage?.result.canAddByStage ?? null },
    };
  });
  return capacityReplaySchema.parse({ version: 1, ...snapshot, rows });
}
