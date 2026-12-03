import { z } from 'zod';

const count = z.number().int().nonnegative();
const instant = z.iso.datetime({ offset: true });

export const jobDiagnosticsSchema = z.object({
  observedAt: instant,
  queued: count,
  running: count,
  failed: count,
  expiredClaims: count,
  oldestDueAt: instant.nullable(),
  oldestDueAgeSeconds: z.number().nonnegative().nullable(),
  incompatibleJobs: count,
  incompatible: z
    .array(
      z.object({
        handler: z.string().min(1),
        handlerVersion: z.number().int().positive(),
        jobs: count,
      }),
    )
    .max(50),
  incompatibleTruncated: z.boolean(),
});

export type JobDiagnostics = z.infer<typeof jobDiagnosticsSchema>;
