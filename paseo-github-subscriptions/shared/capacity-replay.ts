import { defineRpc } from '@getpaseo/plugin';
import { z } from 'zod';
import { capacitySessionSchema, capacityStages } from './capacity.ts';

const timestamp = z.iso.datetime();
const alias = (prefix: string) => z.string().regex(new RegExp(`^${prefix}-[1-9][0-9]*$`));
const provider = alias('provider');
const session = alias('session');
const status = z.enum(['running', 'initializing', 'idle', 'error', 'completed', 'closed', 'other']);
const percentage = z.number().nullable();
const window = z.object({ remainingPct: z.number(), resetsAt: timestamp.nullable() });
const reading = z.object({ at: z.number(), window });
const slots = z.record(z.enum(capacityStages), z.number().int().nonnegative());
const quota = z.object({
  status: z.enum(['available', 'unavailable']).optional(),
  planLabel: z.string().regex(/^(?:Pro|Max(?: \d+x)?)$/).nullable().optional(),
  windows: z.array(z.object({ id: z.enum(['five_hour', 'weekly']), remainingPct: percentage.optional(),
    usedPct: percentage.optional(), resetsAt: timestamp.nullable().optional() })).optional(),
});
const legacyInput = z.object({
  provider, now: z.number(), report: z.object({
    fetchedAt: timestamp.optional(), report: quota.optional(), lastSuccessful: z.object({ report: quota.optional() }).optional(),
  }).optional(),
  agents: z.array(z.object({ id: session, status })), configuredTier: z.enum(['max', 'pro']).optional(),
  warmup: z.boolean().optional(), excluded: z.boolean().optional(), liveMaxAgeMinutes: z.number().optional(), paceEnabled: z.boolean().optional(),
});

export const capacityReplaySchema = z.object({
  version: z.literal(1), generatedAt: timestamp, algorithm: z.enum(['legacy', 'shadow', 'stage']),
  comparison: z.object({ complete: z.boolean(), unobservedHosts: z.number().int().nonnegative() }).nullable(),
  rows: z.array(z.object({
    account: alias('account'), legacy: legacyInput,
    stage: z.object({
      sessions: z.array(capacitySessionSchema.extend({ id: session, hostId: alias('host'), provider, status })),
      missingPeer: z.boolean().optional(),
      calibration: z.object({ scale: z.number(), background: z.number(), conversion: z.number(),
        conversionIntervals: z.number(), pairedShort: z.number(), pairedWeek: z.number() }).optional(),
      short: z.array(reading).optional(), week: z.array(reading).optional(),
      lifetimes: z.partialRecord(z.enum(capacityStages), z.number()).optional(),
    }).nullable(),
    baseline: z.object({ legacy: z.number().int().nonnegative(), stage: slots.nullable() }),
  })),
});

export type CapacityReplay = z.infer<typeof capacityReplaySchema>;
export const capacityReplayInput = defineRpc({ name: 'capacity.replay-input', input: z.object({}), output: capacityReplaySchema });
