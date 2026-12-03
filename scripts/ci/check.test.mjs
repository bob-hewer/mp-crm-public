import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const runner = fileURLToPath(new URL('./check.mjs', import.meta.url));
const database = 'MP_CRM_TEST_DATABASE_URL';
const redis = 'MP_CRM_TEST_REDIS_URL';

function check(settings, requireIntegration = true) {
  const directory = mkdtempSync(join(tmpdir(), 'mp-crm-check-prerequisites-'));
  try {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) =>
          name.toUpperCase() !== 'PATH' && name !== database && name !== redis,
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
    return result.stderr.replaceAll('\r\n', '\n');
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
  for (const [configured, missing] of [
    [database, redis],
    [redis, database],
  ]) {
    const error = check({ [configured]: privateValue });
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
