export const queueSnapshot = {
  observedAt: '2026-10-16T20:00:00.123456+00:00',
  queued: 55,
  running: 2,
  failed: 1,
  expiredClaims: 1,
  oldestDueAt: '2026-10-16T19:55:00+00:00',
  oldestDueAgeSeconds: 300.123456,
  incompatibleJobs: 51,
  incompatible: [{ handler: 'future.handler', handlerVersion: 2, jobs: 1 }],
  incompatibleTruncated: true,
};
