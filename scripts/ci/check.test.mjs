import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  partsFor,
  shardFiles,
  distributePytest,
  distributeBrowser,
  browserShardFiles,
  nativeProgress,
} from './check-parts.mjs';
import { collectChecks } from './check-environment.mjs';

const runner = fileURLToPath(new URL('./check.mjs', import.meta.url));
const database = 'MP_CRM_TEST_DATABASE_URL';
const redis = 'MP_CRM_TEST_REDIS_URL';
const postgresContainer = 'MP_CRM_TEST_POSTGRES_CONTAINER';

function check(settings, requireIntegration = true) {
  const directory = mkdtempSync(join(tmpdir(), 'mp-crm-check-prerequisites-'));
  try {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) =>
          name.toUpperCase() !== 'PATH' &&
          ![database, redis, postgresContainer].includes(name),
      ),
    );
    // No dependency executable is available: even an incorrectly accepted guard
    // cannot start pytest, package checks, Redis or PostgreSQL from this test.
    const result = spawnSync(
      process.execPath,
      [
        runner,
        'test',
        ...(requireIntegration ? ['--require-integration'] : []),
      ],
      { encoding: 'utf8', env: { ...env, PATH: directory, ...settings } },
    );
    assert.equal(result.error, undefined);
    assert.notEqual(result.status, 0);
    return (result.stdout + result.stderr).replaceAll('\r\n', '\n');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('full release validation rejects missing PostgreSQL and Redis before invoking dependencies', () => {
  const error = check({});
  assert.match(
    error,
    /missing: MP_CRM_TEST_DATABASE_URL, MP_CRM_TEST_REDIS_URL/,
  );
  assert.doesNotMatch(error, /spawnSync uv/);
});

test('each required integration URL is checked independently without revealing configured secrets', () => {
  const privateValue = 'private-connection-value-must-not-be-printed';
  for (const missing of [database, redis, postgresContainer]) {
    const settings = {
      [database]: privateValue,
      [redis]: privateValue,
      [postgresContainer]: privateValue,
    };
    delete settings[missing];
    const error = check(settings);
    assert.match(error, new RegExp(`missing: ${missing}(?:\\n|$)`));
    assert.ok(!error.includes(privateValue));
    assert.doesNotMatch(error, /spawnSync uv/);
  }
});

test('blank integration URLs fail instead of silently selecting a smaller suite', () => {
  const error = check({ [database]: ' ', [redis]: '\t' });
  assert.match(
    error,
    /missing: MP_CRM_TEST_DATABASE_URL, MP_CRM_TEST_REDIS_URL/,
  );
});

test('configured integration URLs pass the guard without running external checks in this test', () => {
  const error = check({
    [database]: 'configured-test-db',
    [redis]: 'configured-test-redis',
    [postgresContainer]: 'disposable-postgres',
  });
  assert.doesNotMatch(error, /Required integration testing needs/);
  assert.match(error, /spawnSync uv ENOENT/);
});

test('ordinary local mode does not require integration URLs', () => {
  const error = check({}, false);
  assert.doesNotMatch(error, /Required integration testing needs/);
  assert.match(error, /spawnSync uv ENOENT/);
  assert.match(error, /not integration/);
});

test('ordinary local mode keeps PostgreSQL discovery without requiring Redis', () => {
  const error = check({ [database]: 'configured-test-db' }, false);
  assert.doesNotMatch(error, /Required integration testing needs/);
  assert.match(error, /spawnSync uv ENOENT/);
  assert.doesNotMatch(error, /not integration/);
});

test('release runtime rejects a mutable tag before starting the planned operations', () => {
  const result = spawnSync(
    process.execPath,
    [
      runner,
      'release-runtime',
      'ghcr.io/example/project:latest',
      'a'.repeat(40),
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        RELEASE_OPERATIONS: '["lifecycle"]',
        PREVIOUS_RELEASE: 'null',
      },
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Expected exact candidate digest and commit/);
  assert.doesNotMatch(
    result.stdout,
    /Running pnpm|scripts\/ci\/lifecycle\.mjs/,
  );
});

test('mandatory Node contracts reject a successful runner with skipped cases', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mp-crm-mandatory-node-'));
  try {
    const probe = join(directory, 'probe.test.mjs');
    const report = join(directory, 'results.xml');
    writeFileSync(
      probe,
      "import { test } from 'node:test'; test.skip('missing dependency', () => {});",
    );
    // This child is an independent runner, outside the enclosing node:test process.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        'import {nodeTests} from ' +
          JSON.stringify(
            new URL('./check-environment.mjs', import.meta.url).href,
          ) +
          '; nodeTests([process.argv[1]], process.argv[2])',
        probe,
        report,
      ],
      { encoding: 'utf8', env },
    );
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /Mandatory selection: 1 cases, skipped .*missing dependency/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('parallel pytest groups cover every selected file exactly once', () => {
  const files = Array.from({ length: 17 }, (_, i) => `test-${i}.py`);
  const plan = {
    suites: ['docs', 'server', 'client'],
    operations: ['browser-fixtures', 'lifecycle', 'restore'],
    files: { pytest: files },
    browser: {
      'browser-fixtures': ['app/client/tests/e2e/example.spec.ts'],
    },
  };
  const parts = partsFor({ plan, releaseSource: false });
  const selected = parts
    .filter((part) => part.startsWith('pytest-'))
    .flatMap((part) => shardFiles(plan, part));

  assert.deepEqual(selected.sort(), [...files].sort());
  assert.equal(new Set(selected).size, files.length);
  assert.equal(parts.length, 11);
  assert.ok(parts.includes('runtime'));
  assert.ok(!partsFor({ plan, releaseSource: true }).includes('runtime'));
});

test('independent checks continue after failure without returning success', () => {
  let continued = false;
  assert.throws(
    () =>
      collectChecks((check) => {
        check('Expected failure', () => {
          throw new Error('fixture');
        });
        check('Next check', () => {
          continued = true;
        });
      }),
    AggregateError,
  );
  assert.equal(continued, true);
});

test('weighted pytest distribution is balanced and deterministic', () => {
  const files = Array.from({ length: 12 }, (_, i) => `test-${i}.py`);
  const values = [12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
  const weights = Object.fromEntries(files.map((file, i) => [file, values[i]]));
  const groups = distributePytest(files, weights);
  const loads = groups.map((group) =>
    group.reduce((sum, file) => sum + weights[file], 0),
  );

  assert.equal(groups.length, 6);
  assert.deepEqual(groups.flat().sort(), [...files].sort());
  assert.ok(Math.max(...loads) - Math.min(...loads) <= 1);
  assert.deepEqual(distributePytest([...files].reverse(), weights), groups);
});

test('native progress reads completed tests rather than estimated duration', () => {
  assert.equal(
    nativeProgress('pytest-1', '[gw0] [ 42%] PASSED test_a.py::test_a'),
    '42% tests',
  );
  assert.equal(
    nativeProgress(
      'browser',
      'Running 4 tests using 2 workers\n  ✓ 1 test\n  ✓ 3 test\n',
    ),
    '50% tests (2/4)',
  );
  assert.equal(nativeProgress('runtime', 'Running docker compose'), null);
});

test('hosted browser shards preserve every selected spec exactly once', () => {
  const files = Array.from(
    { length: 41 },
    (_, i) => `app/client/tests/e2e/example-${i}.spec.ts`,
  );
  const plan = {
    suites: ['client', 'server'],
    operations: ['browser-fixtures', 'lifecycle', 'restore'],
    files: {
      pytest: Array.from({ length: 17 }, (_, i) => `test-${i}.py`),
    },
    browser: {
      'browser-fixtures': files,
      lifecycle: ['app/client/tests/e2e/live.spec.ts'],
    },
  };

  const local = { plan, releaseSource: false };
  assert.equal(partsFor(local).length, 11);
  assert.deepEqual(
    browserShardFiles(local, 'browser').sort(),
    [...files].sort(),
  );

  const hosted = { ...local, browserShards: 4 };
  const parts = partsFor(hosted);
  assert.equal(parts.length, 14);
  assert.deepEqual(
    parts.filter((p) => p.startsWith('browser-')),
    ['browser-1', 'browser-2', 'browser-3', 'browser-4'],
  );

  const selected = parts
    .filter((p) => p.startsWith('browser-'))
    .flatMap((p) => browserShardFiles(hosted, p));

  assert.deepEqual(selected.sort(), [...files].sort());
  assert.equal(new Set(selected).size, files.length);

  const reduced = {
    ...hosted,
    plan: {
      ...plan,
      browser: { ...plan.browser, 'browser-fixtures': files.slice(0, 2) },
    },
  };
  assert.deepEqual(
    partsFor(reduced).filter((p) => p.startsWith('browser-')),
    ['browser-1', 'browser-2'],
  );
  assert.throws(() => browserShardFiles(reduced, 'browser-3'));
});

test('browser duration estimates balance files deterministically', () => {
  const files = Array.from({ length: 8 }, (_, i) => `spec-${i}`);
  const weights = Object.fromEntries(files.map((file, i) => [file, 8 - i]));
  const groups = distributeBrowser(files, weights);
  const loads = groups.map((group) =>
    group.reduce((sum, file) => sum + weights[file], 0),
  );

  assert.equal(groups.length, 4);
  assert.deepEqual(loads, [9, 9, 9, 9]);
  assert.deepEqual(groups.flat().sort(), [...files].sort());
  assert.deepEqual(distributeBrowser([...files].reverse(), weights), groups);
});

test('browser progress supports hosted shards', () => {
  assert.equal(
    nativeProgress(
      'browser-4',
      'Running 4 tests using 2 workers\n  ✓ 1 test\n',
    ),
    '25% tests (1/4)',
  );
});
