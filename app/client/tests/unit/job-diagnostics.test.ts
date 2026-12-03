import { expect, it } from 'vitest';
import { jobDiagnosticsSchema } from '@platform/operations/application/job-diagnostics';
import { OperationsApi } from '@platform/operations/application/operations-api';
import { queueSnapshot as snapshot } from './job-diagnostics-fixture';

it('reads the installed diagnostic endpoint with cancellation and exact runtime validation', async () => {
  const controller = new AbortController();
  const api = new OperationsApi({
    async request(path, decoder, options) {
      expect(path).toBe('/api/operations/jobs/diagnostics');
      expect(options?.signal).toBe(controller.signal);
      expect(options?.method).toBeUndefined();
      return decoder.parse(snapshot);
    },
  });
  expect(await api.diagnostics(controller.signal)).toEqual(snapshot);
});

it('preserves an empty queue without inventing an overdue timestamp or age', () => {
  expect(
    jobDiagnosticsSchema.parse({ ...snapshot, oldestDueAt: null, oldestDueAgeSeconds: null }),
  ).toMatchObject({ oldestDueAt: null, oldestDueAgeSeconds: null });
});

it.each([
  { ...snapshot, observedAt: 'yesterday' },
  { ...snapshot, queued: -1 },
  { ...snapshot, expiredClaims: 0.5 },
  { ...snapshot, oldestDueAgeSeconds: -1 },
  { ...snapshot, incompatible: [{ handler: 'x', handlerVersion: 0, jobs: 1 }] },
  { ...snapshot, incompatible: Array.from({ length: 51 }, () => snapshot.incompatible[0]) },
  { queued: 0 },
])('rejects malformed or obsolete diagnostic responses', (value) => {
  expect(jobDiagnosticsSchema.safeParse(value).success).toBe(false);
});
