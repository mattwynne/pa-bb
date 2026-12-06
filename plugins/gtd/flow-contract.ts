import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { actionStatus } from './contract.ts';
import { areaSchema, statuses } from './core/model.ts';

export const flowRetentionDays = 365;
export const flowDayMs = 24 * 60 * 60 * 1000;
// Vancouver observes UTC−07:00 year-round for all observations made by GTD History.
export const flowDay = (at: number) => Math.floor((at - 7 * 60 * 60 * 1000) / flowDayMs);
export const flowDataset = z.enum(['actions', 'projects']);
export type FlowDataset = z.infer<typeof flowDataset>;

const count = z.number().int().nonnegative();
const actionCounts = z.strictObject({ todo: count, in_progress: count, done: count });
const projectCounts = z.strictObject({ active: count, deferred: count, someday: count, done: count });
export const flowCountSchemas = { actions: actionCounts, projects: projectCounts };
const flowCounts = z.union([actionCounts, projectCounts]);
export type FlowCounts = z.infer<typeof flowCounts>;
export const emptyActionCounts = (): z.infer<typeof actionCounts> => ({ todo: 0, in_progress: 0, done: 0 });
export const emptyProjectCounts = (): z.infer<typeof projectCounts> => ({ active: 0, deferred: 0, someday: 0, done: 0 });
export const flowStatuses = { actions: actionStatus.options, projects: statuses };

export const flowRange = z.union([z.literal(30), z.literal(90), z.literal(flowRetentionDays)]);
const flowInput = z.strictObject({
  dataset: flowDataset.default('actions'),
  areaId: areaSchema.shape.id.optional(),
  days: flowRange.default(30),
});
const scopeToken = z.string().min(1).max(128);
const flowState = z.enum(['unconfigured', 'awaiting', 'observed', 'unavailable']);
const flowResponse = z.strictObject({
  state: flowState,
  scope: scopeToken.nullable(),
  lastAttemptAt: count.nullable(),
  asOf: count,
  samples: z.array(z.strictObject({ capturedAt: count, counts: flowCounts })).max(flowRetentionDays),
});
export type FlowResponse = z.infer<typeof flowResponse>;

export const flowRpc = defineRpcContract({
  readFlow: { input: flowInput, output: flowResponse },
  listFlowAreas: {
    input: z.strictObject({ offset: count.default(0), scope: scopeToken.optional() }),
    output: z.strictObject({ scope: scopeToken.nullable(), areas: z.array(areaSchema).max(100), nextOffset: count.nullable() }),
  },
});
