import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  browserFileFilters,
  verifyBrowserDiscovery,
  verifyBrowserReport,
} from './browser-results.mjs';
import {
  classifyTest,
  inventory,
  planChecks,
  releaseContext,
} from './test-selection.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const tests = inventory(root);
const plan = (paths, options) => planChecks(paths, { tests, ...options });
const docs = ['docs/TESTING.md'];
const client = ['mp-frontend/src/App.tsx'];
const release = (paths, releaseType, options) =>
  plan(paths, { target: 'release', releaseType, ...options });

test('fixture and lifecycle drivers receive the exact planned specs, including nested and new live specs', () => {
  const nested = 'mp-frontend/e2e/accounts/login-form.spec.ts';
  const live = 'mp-frontend/e2e/session/new-contract.spec.ts';
  const additions = [
    { path: nested, ...classifyTest(nested) },
    { path: live, ...classifyTest(live), operation: 'lifecycle' },
  ];
  const full = release(undefined, 'major', { tests: [...tests, ...additions] });
  const fixture = browserFileFilters(full.browser['browser-fixtures']).map(
    (filter) => new RegExp(filter),
  );
  const lifecycle = browserFileFilters(full.browser.lifecycle).map(
    (filter) => new RegExp(filter),
  );
  for (const path of [nested, live, 'mp-frontend/e2e/auth-live.spec.ts']) {
    const absolute = join(root, path);
    assert.equal(
      fixture.some((pattern) => pattern.test(absolute)),
      path === nested,
      path,
    );
    assert.equal(
      lifecycle.some((pattern) => pattern.test(absolute)),
      path !== nested,
      path,
    );
  }
  assert.deepEqual(
    Object.values(full.browser).flat().sort(),
    [...full.files.playwright].sort(),
  );
  assert.throws(() => browserFileFilters([]), /No browser specs/);
});

test('browser evidence requires every planned file and successful execution of its cases', () => {
  const temp = mkdtempSync(join(tmpdir(), 'mp-crm-browser-report-'));
  const file = 'nested/login-form.spec.ts';
  const path = 'mp-frontend/e2e/' + file;
  const report = join(temp, 'report.json');
  const stats = { expected: 1, skipped: 0, unexpected: 0, flaky: 0 };
  const passed = { expectedStatus: 'passed', results: [{ status: 'passed' }] };
  function write(tests, summary = stats) {
    writeFileSync(
      report,
      JSON.stringify({
        stats: summary,
        suites: [{ file, suites: [{ specs: [{ tests }] }] }],
      }),
    );
  }
  try {
    write([passed]);
    verifyBrowserReport(report, [path]);
    assert.throws(
      () =>
        verifyBrowserReport(report, [path, 'mp-frontend/e2e/other.spec.ts']),
      /Missing browser specs/,
    );
    assert.throws(
      () => verifyBrowserReport(report, ['mp-frontend/e2e/auth-live.spec.ts']),
      /Unplanned browser spec/,
    );
    write([]);
    assert.throws(
      () => verifyBrowserReport(report, [path]),
      /Incomplete browser spec/,
    );
    write([passed], { ...stats, skipped: 1 });
    assert.throws(
      () => verifyBrowserReport(report, [path]),
      /Incomplete browser run/,
    );
    write([{ expectedStatus: 'failed', results: [{ status: 'failed' }] }]);
    assert.throws(
      () => verifyBrowserReport(report, [path]),
      /Incomplete browser spec/,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('Playwright discovery must include all registered specs and no unclassified files', () => {
  const file = 'workspace.spec.ts';
  const planned = ['mp-frontend/e2e/' + file];
  const found = { suites: [{ file }], errors: [] };
  verifyBrowserDiscovery(found, planned);
  assert.throws(
    () => verifyBrowserDiscovery({ suites: [], errors: [] }, planned),
    /Missing/,
  );
  assert.throws(
    () =>
      verifyBrowserDiscovery(
        { suites: [{ file }, { file: 'unknown.spec.ts' }], errors: [] },
        planned,
      ),
    /Unplanned/,
  );
});

test('classifications mirror native discovery and distinguish live sessions from fixtures', () => {
  const item = (path) => {
    const found = tests.find((test) => test.path === path);
    assert.ok(found, path);
    return found;
  };
  assert.deepEqual(item('mp-backend/cmd/process_linux_test.go').types, [
    'integration',
  ]);
  assert.equal(item('mp-frontend/src/App.test.tsx').runner, 'vitest');
  assert.equal(
    item('mp-frontend/e2e/auth-live.spec.ts').operation,
    'lifecycle',
  );
  assert.equal(
    item('mp-frontend/e2e/record-live.spec.ts').operation,
    'browser-fixtures',
  );
  assert.equal(item('deploy/tests/go_backup.py').priority, 'P0');
  assert.equal(item('deploy/tests/installer.py').operation, 'contracts');
  assert.equal(item('scripts/dev/test_benchmark_tables.py').runner, 'python');
});

test('lockfile and shared fixture changes select all client tests', () => {
  const full = plan(undefined);
  for (const path of [
    'pnpm-lock.yaml',
    'mp-frontend/pnpm-lock.yaml',
    'mp-frontend/e2e/iam.ts',
  ]) {
    const change = plan([path]);
    assert.ok(change.suites.includes('ci'), path);
    assert.ok(change.suites.includes('client'), path);
    assert.deepEqual(change.files.vitest, full.files.vitest, path);
    assert.deepEqual(change.browser, full.browser, path);
  }
  for (const name of [
    'iam-password',
    'workspace',
    'workspace-builder-board',
    'workspace-calendar',
  ]) {
    const path = `mp-frontend/e2e/${name}.spec.ts`;
    assert.deepEqual(plan([path]).browser['browser-fixtures'], [path]);
  }
});

test('native discovery includes new and nested tests; unsupported test entry points fail validation', () => {
  const temp = mkdtempSync(join(tmpdir(), 'mp-crm-test-discovery-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: temp });
    const nested = 'mp-backend/internal/nested/new_behavior_test.go';
    mkdirSync(join(temp, 'mp-backend/internal/nested'), { recursive: true });
    writeFileSync(join(temp, nested), 'package nested\n');
    const [found] = inventory(temp);
    assert.equal(found.path, nested);
    assert.equal(found.priority, 'P0');
    for (const path of [
      'unregistered.test.ts',
      'app/client/unknown.spec.ts',
      'deploy/tests/unknown.py',
    ]) {
      const file = join(temp, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '');
      assert.throws(() => inventory(temp), {
        message: 'Unregistered test entry point: ' + path,
      });
      rmSync(file);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('documentation changes skip runtime unless expanded; unmapped changes and absent ranges widen', () => {
  assert.deepEqual(plan(docs, { target: 'main' }).suites, ['docs']);
  assert.deepEqual(
    plan(['GLOSSARY.md', 'docs/agents/domain.md', 'docs/adr/0001-example.md'], {
      target: 'main',
    }).suites,
    ['docs'],
  );
  const full = plan(docs, { expand: true });
  for (const paths of [
    undefined,
    [],
    ['new/config.toml'],
    ['app/server/pyproject.toml'],
    ['scripts/ci/test-selection.mjs'],
  ]) {
    const broad = plan(paths);
    assert.deepEqual(broad.files, full.files);
    assert.deepEqual(broad.operations, full.operations);
  }
  for (const action of [
    'browser-fixtures',
    'contracts',
    'lifecycle',
    'restore',
  ])
    assert.ok(full.operations.includes(action), action);
  assert.ok(!full.operations.includes('upgrade'));
});

test('shared rules fixtures reach the client and server on both PR targets', () => {
  for (const target of ['develop', 'main']) {
    const fixture = plan(
      ['mp-backend/internal/core/expressions/testdata/filter-cases.json'],
      { target },
    );
    assert.ok(fixture.files.vitest.includes('mp-frontend/src/App.test.tsx'));
    assert.ok(fixture.files.go.length > 0);
  }
});

test('component changes include transitive consumers and stable PR runtime acceptance', () => {
  const database = plan(['mp-backend/internal/postgres/records.go'], {
    target: 'main',
  });
  assert.ok(
    database.areas.includes('api') && database.areas.includes('client'),
  );
  assert.ok(
    database.files.go.length &&
      database.files.vitest.length &&
      database.files.playwright.length,
  );
  assert.ok(database.operations.includes('restore'));
  const develop = plan(client, { target: 'develop' });
  assert.ok(
    develop.files.vitest.length &&
      develop.operations.includes('browser-fixtures'),
  );
  assert.equal(develop.smoke, false);
  assert.equal(plan(client, { target: 'main' }).smoke, true);
  assert.ok(!develop.suites.includes('server'));
  assert.ok(
    plan(['mp-frontend/e2e/auth-live.spec.ts'], { target: 'develop' }).smoke,
  );
});

test('release levels are cumulative, with explicit applicability for upgrade and install checks', () => {
  const patch = release(client, 'patch');
  const minor = release(client, 'minor');
  const major = release(client, 'major');
  assert.equal(patch.smoke, true);
  assert.ok(patch.files.vitest.some((path) => path.endsWith('App.test.tsx')));
  assert.ok(minor.files.go.length > patch.files.go.length);
  for (const [runner, files] of Object.entries(minor.files)) {
    assert.ok(patch.files[runner].every((file) => files.includes(file)));
    assert.ok(files.every((file) => major.files[runner].includes(file)));
  }
  for (const operation of ['lifecycle', 'upgrade', 'restore'])
    assert.ok(minor.operations.includes(operation), operation);
  for (const check of tests.filter(
    ({ priority, operation, runner }) =>
      priority === 'P0' && !operation && runner in minor.files,
  ))
    assert.ok(minor.files[check.runner].includes(check.path), check.path);
  const first = release(docs, 'prerelease', {
    firstPublic: true,
    purpose: 'targeted',
  });
  assert.deepEqual(first.files, major.files);
  assert.ok(!first.operations.includes('upgrade'));
  assert.ok(first.operations.includes('release-install'));
  assert.deepEqual(
    release(docs, 'prerelease', { purpose: 'qualification' }).files,
    major.files,
  );
  assert.deepEqual(
    release(docs, 'prerelease', { purpose: 'integration' }).files,
    release(docs, 'minor').files,
  );
  assert.deepEqual(
    release(docs, 'prerelease', { purpose: 'targeted' }).files,
    release(docs, 'patch').files,
  );
});

test('release context derives scope from the preceding public tag and candidate manifest', () => {
  assert.equal(releaseContext('1.0.0', 'v0.9.4').releaseType, 'major');
  assert.equal(releaseContext('1.1.0', 'v1.0.1').releaseType, 'minor');
  assert.equal(releaseContext('1.1.2', 'v1.1.1').releaseType, 'patch');
  for (const [stage, purpose] of [
    ['alpha', 'targeted'],
    ['beta', 'integration'],
    ['rc', 'qualification'],
  ]) {
    assert.deepEqual(releaseContext('1.1.0-' + stage + '.1', 'v1.0.0'), {
      releaseType: 'prerelease',
      purpose,
      firstPublic: false,
    });
  }
  assert.equal(releaseContext('0.1.0-alpha.1', null).firstPublic, true);
  assert.throws(() => releaseContext('1.0.0', 'v1.1.0'));
  assert.throws(() => releaseContext('1.1.0', 'v1.0.0-beta.1'));
});

test('Compose qualification skips old images before the new deployment protocol', () => {
  for (const candidate of ['0.1.0-alpha.2', '0.1.0-alpha.3']) {
    const context = releaseContext(candidate, 'v0.1.0-alpha.1');
    const plan = planChecks(docs, {
      target: 'release',
      tests,
      ...context,
    });
    assert.ok(!plan.operations.includes('upgrade'));
    assert.ok(plan.operations.includes('lifecycle'));
    assert.ok(plan.operations.includes('restore'));
    assert.ok(
      plan.excluded.some(
        ({ path, reason }) =>
          path.endsWith('upgrade-drill.mjs') &&
          /deployment protocol/.test(reason),
      ),
    );
  }
  const future = releaseContext('0.1.0-alpha.4', 'v0.1.0-alpha.1');
  assert.ok(
    planChecks(docs, {
      target: 'release',
      tests,
      ...future,
    }).operations.includes('upgrade'),
  );
  assert.throws(() => releaseContext('0.1.0-alpha.1', 'v0.1.0-alpha.1'));
});

test('ordinary release version preparation preserves impact selection; a dependency edit expands it', () => {
  const temp = mkdtempSync(join(tmpdir(), 'mp-crm-version-impact-'));
  const paths = ['package.json', 'mp-frontend/package.json'];
  function writeVersion(version, dependency = '') {
    for (const path of paths)
      writeFileSync(
        join(temp, path),
        JSON.stringify({ name: 'crm', version, dependency }),
      );
  }
  try {
    mkdirSync(join(temp, 'mp-frontend'), { recursive: true });
    const git = (...args) =>
      execFileSync('git', args, { cwd: temp, stdio: 'ignore' });
    git('init', '-q');
    writeVersion('1.0.0');
    git('add', '--', ...paths);
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-qm',
      'Baseline',
    );
    writeVersion('1.0.1');
    const options = {
      root: temp,
      base: 'HEAD',
      releaseType: 'patch',
      target: 'release',
      tests,
    };
    const normal = planChecks(paths, options);
    assert.ok(normal.areas.includes('version'));
    assert.ok(normal.files.node.includes('scripts/ci/version.test.mjs'));
    assert.ok(
      normal.files.go.length <
        planChecks(paths, { ...options, expand: true }).files.go.length,
    );
    writeVersion('1.0.1', 'changed');
    assert.deepEqual(
      planChecks(paths, options).files,
      planChecks(paths, { ...options, expand: true }).files,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
