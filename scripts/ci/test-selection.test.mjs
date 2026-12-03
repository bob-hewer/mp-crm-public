import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyTest, planChecks } from './test-selection.mjs';

test('classifies representative contracts, real integration, browser, and secondary UI checks', () => {
  assert.deepEqual(
    classifyTest(
      'app/server/tests/test_acl_postgres.py',
      'pytestmark = pytest.mark.integration',
    ),
    {
      runner: 'pytest',
      types: ['integration'],
      priority: 'P0',
      areas: ['acl'],
    },
  );
  assert.deepEqual(
    classifyTest('app/client/tests/unit/login-page-contract.test.ts'),
    {
      runner: 'vitest',
      types: ['contract'],
      priority: 'P0',
      areas: ['identity'],
    },
  );
  assert.deepEqual(
    classifyTest('app/client/tests/e2e/table-formatting.spec.ts'),
    {
      runner: 'playwright',
      types: ['e2e'],
      priority: 'P1',
      areas: ['records'],
    },
  );
  assert.deepEqual(classifyTest('app/client/tests/unit/icon-picker.test.ts'), {
    runner: 'vitest',
    types: ['unit'],
    priority: 'P2',
    areas: ['client'],
  });
  assert.equal(classifyTest('new/tests/test_first.rs'), null);
  assert.deepEqual(classifyTest('deploy/tests/compose-contract.sh'), {
    runner: 'bash',
    types: ['operational', 'contract'],
    priority: 'P0',
    areas: ['operations'],
  });
  assert.deepEqual(classifyTest('app/server/tests/automation_f7_mixed.py'), {
    runner: 'python',
    types: ['performance'],
    priority: 'P1',
    areas: ['workflows'],
  });
});

test('docs-only PRs avoid runtime checks and can be expanded explicitly', () => {
  assert.deepEqual(
    planChecks(['docs/architecture/ACTIONS.md', 'CONTRIBUTING.md']),
    {
      reason: 'documentation only',
      suites: ['docs'],
      smoke: false,
    },
  );
  const expanded = planChecks(['docs/architecture/ACTIONS.md'], {
    expand: true,
  });
  assert.ok(
    expanded.suites.includes('server') && expanded.suites.includes('client'),
  );
  assert.equal(expanded.smoke, true);
});

test('API and shared changes select consumers and unknown files fail open to full verification', () => {
  const shared = planChecks(['app/server/src/mp_crm/api/error_handlers.py'], {
    target: 'main',
  });
  assert.ok(
    shared.suites.includes('server') && shared.suites.includes('client'),
  );
  assert.equal(shared.smoke, true);
  assert.deepEqual(
    planChecks(['unmapped-config.txt']).suites,
    planChecks(undefined, { expand: true }).suites,
  );
});

test('client edits select client suites and main smoke; critical releases never narrow to docs', () => {
  const changedClient = ['app/client/src/core/ui/AppVersion.vue'];
  assert.deepEqual(planChecks(changedClient, { target: 'main' }), {
    reason: 'affected areas: client',
    suites: ['docs', 'ci', 'client'],
    smoke: true,
  });
  assert.equal(planChecks(changedClient, { target: 'develop' }).smoke, false);
  assert.equal(
    planChecks(['docs/TESTING.md'], { target: 'release' }).smoke,
    true,
  );
});

test('a touched tool or dependency lock broadens checks without hiding operational impacts', () => {
  for (const path of [
    'scripts/ci/test-selection.mjs',
    'app/pnpm-lock.yaml',
    '.github/workflows/ci.yml',
    'deploy/snapshot.sh',
  ]) {
    assert.equal(planChecks([path]).smoke, true, path);
  }
});
