import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  partsFor,
  goGroups,
  hostedBrowserShards,
  distributeBrowser,
  browserShardFiles,
  nativeProgress,
} from './check-parts.mjs';
import { collectChecks, verifyReport } from './check-environment.mjs';
import { inventory } from './test-selection.mjs';

const runner = fileURLToPath(new URL('./check.mjs', import.meta.url));
test('each Go runner owns a disposable database and rejects missing or extra shards', () => {
  const groups = goGroups();
  assert.deepEqual(
    [...groups.values()],
    [
      ['core'],
      ['application'],
      ['postgres', '1', '4'],
      ['postgres', '2', '4'],
      ['postgres', '3', '4'],
      ['postgres', '4', '4'],
    ],
  );
  for (const argv of [
    [],
    ['core', 'extra'],
    ['postgres', '0', '4'],
    ['postgres', '5', '4'],
  ]) {
    const result = spawnSync('bash', ['scripts/ci/test-go.sh', ...argv], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Usage:/);
  }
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

test('JUnit evidence must match the planned Node and Vitest files exactly', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'mp-crm-file-evidence-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const report = join(directory, 'results.xml');
  for (const [kind, attribute, file, other] of [
    ['node', 'file', 'scripts/ci/check.test.mjs', 'scripts/ci/extra.test.mjs'],
    ['vitest', 'classname', 'src/App.test.tsx', 'src/Extra.test.tsx'],
  ]) {
    const observed = kind === 'node' ? join(process.cwd(), file) : file;
    writeFileSync(
      report,
      `<testsuites><testcase name="passes" ${attribute}="${observed}"/></testsuites>`,
    );
    verifyReport(report, kind, [file]);
    assert.throws(() => verifyReport(report, kind, [file, other]));
    assert.throws(() => verifyReport(report, kind, [other]));
  }
});

test('preflight executes each Go group once and leaves exact release runtime to the candidate job', () => {
  const plan = {
    suites: ['docs', 'server', 'client'],
    operations: ['browser-fixtures', 'lifecycle', 'restore'],
    browser: { 'browser-fixtures': ['mp-frontend/e2e/example.spec.ts'] },
  };
  const parts = partsFor({ plan });
  assert.deepEqual(
    parts.filter((part) => part.startsWith('go-')),
    [...goGroups().keys()],
  );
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

test('native progress reads completed tests rather than estimated duration', () => {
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
    (_, i) => `mp-frontend/e2e/example-${i}.spec.ts`,
  );
  const plan = {
    suites: ['client', 'server'],
    operations: ['browser-fixtures', 'lifecycle', 'restore'],
    browser: {
      'browser-fixtures': files,
      lifecycle: ['mp-frontend/e2e/live.spec.ts'],
    },
  };

  const local = { plan, releaseSource: false };
  assert.equal(partsFor(local).length, 10);
  assert.deepEqual(
    browserShardFiles(local, 'browser').sort(),
    [...files].sort(),
  );

  const hosted = { ...local, browserShards: hostedBrowserShards };
  const parts = partsFor(hosted);
  assert.equal(parts.length, 15);
  assert.deepEqual(
    parts.filter((p) => p.startsWith('browser-')),
    [
      'browser-1',
      'browser-2',
      'browser-3',
      'browser-4',
      'browser-5',
      'browser-6',
    ],
  );
  assert.throws(() => partsFor({ ...local, browserShards: 7 }));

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

test('browser duration estimates cover active fixtures and use positive milliseconds', () => {
  const weights = JSON.parse(
    readFileSync(new URL('./browser-weights.json', import.meta.url), 'utf8'),
  );
  const fixtures = inventory()
    .filter(({ operation }) => operation === 'browser-fixtures')
    .map(({ path }) => path);
  assert.ok(Object.keys(weights).length > 0);
  for (const [path, duration] of Object.entries(weights)) {
    assert.ok(fixtures.includes(path), path);
    assert.ok(Number.isSafeInteger(duration) && duration > 0, path);
  }
  const groups = distributeBrowser(fixtures);
  assert.deepEqual(groups, distributeBrowser(fixtures, weights));
  assert.deepEqual(groups.flat().sort(), [...fixtures].sort());
});

test('browser duration estimates balance files deterministically', () => {
  const files = Array.from({ length: 12 }, (_, i) => `spec-${i}`);
  const weights = Object.fromEntries(files.map((file, i) => [file, 12 - i]));
  const groups = distributeBrowser(files, weights);
  const loads = groups.map((group) =>
    group.reduce((sum, file) => sum + weights[file], 0),
  );

  assert.equal(groups.length, 6);
  assert.deepEqual(loads, [13, 13, 13, 13, 13, 13]);
  assert.deepEqual(groups.flat().sort(), [...files].sort());
  assert.deepEqual(distributeBrowser([...files].reverse(), weights), groups);
});

test('browser progress supports hosted shards', () => {
  assert.equal(
    nativeProgress(
      'browser-6',
      'Running 4 tests using 2 workers\n  ✓ 1 test\n',
    ),
    '25% tests (1/4)',
  );
});
