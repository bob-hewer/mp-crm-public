import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { browserFileFilters, verifyBrowserReport } from './browser-results.mjs';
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
const client = ['app/client/src/core/ui/AppVersion.vue'];
const release = (paths, releaseType, options) =>
  plan(paths, { target: 'release', releaseType, ...options });

test('fixture and lifecycle drivers receive the exact planned specs, including nested and new live specs', () => {
  const nested = 'app/client/tests/e2e/accounts/login-form.spec.ts';
  const live = 'app/client/tests/e2e/session/new-contract.spec.ts';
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
  for (const path of [
    nested,
    live,
    'app/client/tests/e2e/login-form.spec.ts',
  ]) {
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
  const path = 'app/client/tests/e2e/' + file;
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
        verifyBrowserReport(report, [
          path,
          'app/client/tests/e2e/other.spec.ts',
        ]),
      /Missing browser specs/,
    );
    assert.throws(
      () =>
        verifyBrowserReport(report, [
          'app/client/tests/e2e/login-form.spec.ts',
        ]),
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

test('classifications reflect production imports, real Redis, UI priorities and load contracts', () => {
  const item = (name) => {
    const found = tests.find(({ path }) => path.endsWith('/' + name));
    assert.ok(found, name);
    return found;
  };
  const redis = item('test_cache_publication_redis.py');
  assert.ok(redis.types.includes('integration'));
  assert.ok(redis.areas.includes('cache'));
  const acl = item('test_acl_perf_baseline_postgres.py');
  assert.ok(
    acl.types.includes('performance') && acl.types.includes('integration'),
  );
  assert.equal(acl.priority, 'P0');
  assert.equal(item('icon-catalogue.test.ts').priority, 'P2');
  assert.equal(item('calendar-order.test.ts').priority, 'P1');
  assert.equal(item('live-stack.spec.ts').operation, 'lifecycle');
  assert.equal(item('test_pytest_basetemp_probe.py').operation, 'isolation');
});

test('native discovery includes new and nested tests; unsupported test entry points fail validation', () => {
  const temp = mkdtempSync(join(tmpdir(), 'mp-crm-test-discovery-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: temp });
    const nested = 'app/server/tests/nested/new_behavior_test.py';
    mkdirSync(join(temp, 'app/server/tests/nested'), { recursive: true });
    writeFileSync(join(temp, nested), 'def test_new_behavior(): pass\n');
    const [found] = inventory(temp);
    assert.equal(found.path, nested);
    assert.equal(found.priority, 'P0');
    writeFileSync(join(temp, 'unregistered.test.ts'), 'export {};\n');
    assert.throws(() => inventory(temp), /unregistered.test.ts/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('documentation changes skip runtime unless expanded; unmapped changes and absent ranges widen', () => {
  assert.deepEqual(plan(docs, { target: 'main' }).suites, ['docs']);
  const full = plan(docs, { expand: true });
  for (const paths of [
    undefined,
    [],
    ['new/config.toml'],
    ['app/server/tests/conftest.py'],
    ['scripts/ci/test-selection.mjs'],
  ]) {
    const broad = plan(paths);
    assert.deepEqual(broad.files, full.files);
    assert.deepEqual(broad.operations, full.operations);
  }
  for (const action of [
    'browser-fixtures',
    'compose',
    'caddy',
    'lifecycle',
    'restore',
    'recovery',
    'isolation',
  ])
    assert.ok(full.operations.includes(action), action);
  assert.ok(!full.operations.includes('upgrade'));
});

test('shared formula and field rules fixtures reach the client and server on both PR targets', () => {
  for (const [fixture, vitest, pytest] of [
    [
      'app/client/tests/fixtures/formula-cases.json',
      'app/client/tests/unit/workflow-expression.test.ts',
      'app/server/tests/test_calculations_language.py',
    ],
    [
      'app/client/tests/fixtures/field-rule-cases.json',
      'app/client/tests/unit/field-rules.test.ts',
      'app/server/tests/test_field_rules.py',
    ],
  ]) {
    for (const target of ['develop', 'main']) {
      const fixtureOnly = plan([fixture], { target });
      assert.ok(fixtureOnly.files.vitest.includes(vitest));
      assert.ok(fixtureOnly.files.pytest.includes(pytest));
    }
  }
});

test('component changes include transitive consumers and stable PR runtime acceptance', () => {
  const database = plan(['app/server/src/mp_crm/orm/unit_of_work.py'], {
    target: 'main',
  });
  assert.ok(
    database.areas.includes('api') && database.areas.includes('client'),
  );
  assert.ok(
    database.files.pytest.length &&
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
    plan(['app/client/tests/e2e/login-form.spec.ts'], { target: 'develop' })
      .smoke,
  );
});

test('release levels are cumulative, with explicit applicability for upgrade and experiment artifacts', () => {
  const patch = release(client, 'patch');
  const minor = release(client, 'minor');
  const major = release(client, 'major');
  assert.equal(patch.smoke, true);
  assert.ok(
    patch.files.vitest.some((path) => path.endsWith('icon-catalogue.test.ts')),
  );
  assert.ok(minor.files.pytest.length > patch.files.pytest.length);
  for (const [runner, files] of Object.entries(minor.files)) {
    assert.ok(patch.files[runner].every((file) => files.includes(file)));
    assert.ok(files.every((file) => major.files[runner].includes(file)));
  }
  for (const operation of [
    'lifecycle',
    'upgrade',
    'isolation',
    'restore',
    'recovery',
  ])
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
  assert.ok(
    first.excluded.some(
      ({ path, reason }) =>
        path.endsWith('automation_f7_mixed.py') && /frozen/i.test(reason),
    ),
  );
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
  const paths = [
    'package.json',
    'app/package.json',
    'app/server/pyproject.toml',
    'app/server/uv.lock',
  ];
  function writeVersion(version, dependency = '') {
    for (const path of paths) {
      const content = path.endsWith('.json')
        ? JSON.stringify({ name: 'crm', version })
        : (path.endsWith('.lock') ? '[[package]]' : '[project]') +
          '\nname = "mp-crm-server"\nversion = "' +
          version +
          '"\n';
      writeFileSync(
        join(temp, path),
        content + (path.endsWith('.lock') ? dependency : ''),
      );
    }
  }
  try {
    mkdirSync(join(temp, 'app/server'), { recursive: true });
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
    assert.ok(
      normal.files.pytest.includes('app/server/tests/test_product_version.py'),
    );
    assert.ok(
      normal.files.pytest.length <
        planChecks(paths, { ...options, expand: true }).files.pytest.length,
    );
    writeVersion(
      '1.0.1',
      '\n[[package]]\nname = "new-dependency"\nversion = "1"\n',
    );
    assert.deepEqual(
      planChecks(paths, options).files,
      planChecks(paths, { ...options, expand: true }).files,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
