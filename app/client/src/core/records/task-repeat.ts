import { z } from 'zod';

export const repeatUnits = ['day', 'week', 'month', 'year'] as const;
const settings = {
  timeZone: z.string(),
  until: z.iso.date().nullable(),
};
export const taskRepeatRuleSchema = z.discriminatedUnion('mode', [
  z.object({ ...settings, mode: z.literal('after_completion') }),
  z.object({
    ...settings,
    mode: z.literal('scheduled'),
    unit: z.enum(repeatUnits),
    interval: z.int().min(1).max(10_000),
    monthPosition: z.union([z.literal(-1), z.int().min(1).max(5)]).nullish(),
    weekdays: z.array(z.int().min(0).max(6)).max(7),
  }),
]);
export const taskRepeatStateSchema = z.object({
  token: z.string().nullable(),
  rule: taskRepeatRuleSchema.nullable(),
  canConfigure: z.boolean(),
});

export type TaskRepeatRule = z.infer<typeof taskRepeatRuleSchema>;
