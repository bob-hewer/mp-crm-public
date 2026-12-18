// Treat Go packages as one boundary. API changes can affect every React
// consumer, and backend changes also affect maintenance and recovery.
export const dependencies = {
  server: [],
  api: ['server'],
  client: ['api'],
  browser: ['client'],
  deployment: ['server'],
  recovery: ['deployment'],
  ci: [],
  version: [],
};

export function sourceArea(path) {
  if (path.startsWith('mp-backend/')) return 'server';
  if (
    /^mp-(?:frontend\/(?:src|resources|public)\/|packages\/fullcalendar-gantt\/)/.test(
      path,
    )
  )
    return 'client';
  if (/^deploy\/go-(?:dev|production)\//.test(path)) return 'deployment';
}

export function consumers(areas) {
  const affected = new Set(areas);
  for (const area of affected) {
    for (const [consumer, inputs] of Object.entries(dependencies))
      if (inputs.includes(area)) affected.add(consumer);
  }
  return affected;
}

const operations = {
  'deploy/tests/go_backup.py': ['python', 'contracts', 'recovery'],
  'deploy/tests/installer.py': ['python', 'contracts', 'deployment'],
  'scripts/dev/test_benchmark_tables.py': ['python', 'contracts', 'server'],
  'scripts/ci/installed-release.mjs': [
    'workflow',
    'release-install',
    'deployment',
  ],
  'scripts/ci/lifecycle.mjs': ['workflow', 'lifecycle', 'deployment'],
  'scripts/ci/test-go-production.sh': ['bash', 'restore', 'recovery'],
  'scripts/ci/upgrade-drill.mjs': ['workflow', 'upgrade', 'deployment'],
};

export function classifyTest(path, source = '') {
  if (Object.hasOwn(operations, path)) {
    const [runner, operation, area] = operations[path];
    return {
      runner,
      operation,
      areas: [area],
      types: ['operational'],
      priority: 'P0',
    };
  }
  if (/^mp-backend\/.+_test\.go$/.test(path)) {
    const integration =
      /\/internal\/(?:postgres|redis|app)\/|^mp-backend\/cmd\//.test(path) ||
      /MPCRM_TEST_/.test(source);
    const types = [integration ? 'integration' : 'unit'];
    if (/func Benchmark|MPCRM_TEST_(?:UNIQUE_SETS|WIDE_QUERIES)/.test(source))
      types.push('performance');
    return { runner: 'go', types, areas: ['server'], priority: 'P0' };
  }
  if (/^mp-frontend\/src\/.+\.test\.tsx?$/.test(path))
    return {
      runner: 'vitest',
      types: ['unit'],
      areas: ['client'],
      priority: 'P0',
    };
  if (/^mp-frontend\/e2e\/.+\.spec\.ts$/.test(path))
    return {
      runner: 'playwright',
      types: ['e2e'],
      areas: ['browser'],
      priority: 'P0',
      operation:
        path === 'mp-frontend/e2e/auth-live.spec.ts'
          ? 'lifecycle'
          : 'browser-fixtures',
    };
  if (/^scripts\/ci\/.+\.test\.mjs$/.test(path))
    return {
      runner: 'node',
      types: ['contract'],
      areas: ['ci'],
      priority: 'P0',
    };
  return null;
}

// All listed probes require the retired installer and its Compose overlays.
// Keep this exclusion explicit so a new deployment probe cannot silently skip CI.
const retired = new Set([
  'deploy/tests/caddy.test.mjs',
  'deploy/tests/compose-contract.sh',
  'deploy/tests/compose-single-owner.sh',
  'deploy/tests/launcher-development.sh',
  'deploy/tests/storage_snapshot.py',
  'deploy/tests/test-stands.py',
  'scripts/ci/restore-drill.mjs',
]);

export function isTestCandidate(path) {
  // The host checks run inside the interactive installer suite.
  if (path === 'deploy/tests/install-host.sh') return false;
  // app/ is retained as a migration reference, outside the active product.
  if (path.startsWith('app/') || retired.has(path)) return false;
  return (
    /(?:^|\/)(?:test_.+|.+_test)\.(?:py|rs|go)$|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(
      path,
    ) ||
    /^deploy\/tests\/.+\.(?:sh|py|mjs)$|^scripts\/ci\/.+-drill\.mjs$/.test(
      path,
    ) ||
    Object.hasOwn(operations, path)
  );
}
