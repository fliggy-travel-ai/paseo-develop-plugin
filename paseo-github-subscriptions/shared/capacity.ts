import { defineRpc } from '@getpaseo/plugin';
import { z } from 'zod';

export const capacityStages = ['heavy', 'medium', 'light'] as const;
export type CapacityStage = typeof capacityStages[number];
export type CapacitySessionStage = CapacityStage | 'idle';
export const nonMainCapacityStage = (status: string) =>
  status === 'running' || status === 'initializing' ? 'heavy' : 'idle';
export const capacitySessionSchema = z.object({
  id: z.string(), hostId: z.string(), provider: z.string(), status: z.string(),
  role: z.enum(['main', 'child', 'chief', 'other']),
  stage: z.enum([...capacityStages, 'idle']),
});
export type CapacitySession = z.infer<typeof capacitySessionSchema>;
const peerSessionSchema = capacitySessionSchema.extend({ stage: z.enum(capacityStages) });
export const capacityPeerLoadSchema = z.object({
  accounts: z.array(z.object({ key: z.string(), sessions: z.array(peerSessionSchema) })),
  unresolved: z.boolean(),
});
export const capacityPeerLoad = defineRpc({ name: 'capacity.peer-load', input: z.object({ keys: z.array(z.string()) }), output: capacityPeerLoadSchema });

export const capacitySnapshot = defineRpc({
  name: 'capacity.snapshot',
  input: z.object({}),
  output: z.object({
    generatedAt: z.string(), totalCanAdd: z.number(), recommendedProvider: z.string().nullable(),
    accounts: z.array(z.unknown()), excluded: z.array(z.object({ provider: z.string(), reason: z.string() })),
    algorithm: z.enum(['legacy', 'shadow', 'stage']).optional(),
    comparison: z.object({
      totalCanAdd: z.number().int(), recommendedProvider: z.string().nullable(),
      complete: z.boolean(), unobservedHosts: z.number().int(),
      rows: z.array(z.object({
        provider: z.string(), accountKey: z.string().nullable(), rank: z.number().int().nullable(),
        reason: z.string(), canAdd: z.number().int(), canAddLight: z.number().int(),
        fiveHourRemainingPct: z.number().nullable(), weeklyRemainingPct: z.number().nullable(),
        fiveHourGapPctPerHour: z.number().nullable(), weeklyGapPctPerHour: z.number().nullable(),
      })),
    }).optional(),
  }),
});

export const capacityClearReview = defineRpc({
  name: 'capacity.clear-review',
  input: z.object({ agentId: z.string().min(1) }),
  output: z.object({ ok: z.boolean(), autoResume: z.boolean().nullable() }),
});
