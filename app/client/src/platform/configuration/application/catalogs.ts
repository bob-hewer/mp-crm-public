import { z } from 'zod';

export const catalogItemSchema = z.object({
  id: z.string().uuid(),
  key: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/),
  label: z.string().trim().min(1).max(120),
  order: z.number().int(),
  active: z.boolean(),
  color: z
    .string()
    .regex(/^#[a-f0-9]{6}$/i)
    .optional(),
  icon: z.string().optional(),
  description: z.string().optional(),
});

export const catalogSchema = z.object({
  id: z.string().uuid(),
  key: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/),
  label: z.string().trim().min(1).max(120),
  active: z.boolean(),
  owner: z
    .object({
      kind: z.literal('pipeline'),
      objectKey: z.string(),
      statusField: z.string(),
    })
    .optional(),
  items: z.array(catalogItemSchema),
});

export type CatalogItemSource = z.infer<typeof catalogItemSchema>;
export type CatalogSource = z.infer<typeof catalogSchema>;
