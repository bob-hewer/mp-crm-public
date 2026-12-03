import { z } from 'zod';

export const reminderRuleSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.enum(['before_deadline', 'before_start', 'before_end']),
    minutes: z.int().min(0).max(43200),
  }),
  z.object({ kind: z.literal('at_time'), runAt: z.iso.datetime({ offset: true }) }),
]);
export const taskRemindersSchema = z.object({
  revision: z.uuid().nullable(),
  hasDeadline: z.boolean(),
  rules: z.array(reminderRuleSchema).max(10),
});
export type ReminderRule = z.infer<typeof reminderRuleSchema>;
export type TaskReminderState = z.infer<typeof taskRemindersSchema>;

export interface ReminderDraft {
  id: number;
  kind: ReminderRule['kind'];
  minutes: string;
  preset: string;
  unit: number;
  at: string;
  original?: { at: string; runAt: string };
}
