import { z } from 'zod'

export const checklist = z.array(z.strictObject({ text: z.string(), checked: z.boolean() }))
export type ChecklistItem = z.infer<typeof checklist>[number]
