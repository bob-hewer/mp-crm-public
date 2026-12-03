import { z } from 'zod';
const entrySchema = z.object({
  id: z.string().optional(),
  kind: z.enum(['folder', 'section', 'object', 'link']).optional(),
  label: z.string(),
  parentId: z.string().nullable().optional(),
  objectKey: z.string().optional(),
  tasksEnabled: z.boolean().optional(),
  target: z.string().optional(),
  folder: z.string().optional(),
  order: z.number().optional(),
  icon: z.string().optional(),
  color: z.string().optional(),
});
export const navigationSchema = z.object({
  entries: z.array(entrySchema),
  administration: z.boolean(),
  policyRevision: z.number().int(),
  configured: z.boolean().optional(),
});
export const translationsSchema = z.object({
  locale: z.string(),
  common: z.record(z.string(), z.string()),
  entities: z.record(
    z.string(),
    z.object({
      singular: z.string().optional(),
      plural: z.string().optional(),
      fields: z.record(z.string(), z.string()),
      fieldLabelKeys: z.record(z.string(), z.string()).optional(),
    }),
  ),
});
export type NavigationEntry = z.infer<typeof entrySchema>;
export type Translations = z.infer<typeof translationsSchema>;
