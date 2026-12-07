import { z } from 'zod';
import { conditionsSchema } from '@core/filters/conditions-schema';

export const coloringSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('field'), field: z.string() }),
  z.object({
    mode: z.literal('conditions'),
    rules: z
      .array(z.object({ color: z.string().regex(/^#[0-9a-f]{6}$/i), filters: conditionsSchema }))
      .max(16),
  }),
]);
export type Coloring = z.infer<typeof coloringSchema>;
