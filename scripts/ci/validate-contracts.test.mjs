import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

test('example gate accepts only empty operator fields', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), 'mp-crm-contracts-'));
  try {
    for (const file of [
      'package.json',
      'mp-frontend/package.json',
      'deploy/go-production/.env.example',
      '.env.example',
    ]) {
      mkdirSync(dirname(join(directory, file)), { recursive: true });
      writeFileSync(
        join(directory, file),
        readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n'),
      );
    }
    execFileSync('git', ['init', '--quiet'], { cwd: directory });
    const example = join(directory, '.env.example');
    const original = readFileSync(example, 'utf8');
    assert.match(original, /^DB_PASSWORD=$/m);
    assert.doesNotMatch(
      original,
      /^(?:MP_CRM_DATABASE_URL|BOOTSTRAP_ADMIN_PASSWORD)=/m,
    );
    const check = () =>
      spawnSync(
        process.execPath,
        [join(root, 'scripts/ci/validate-contracts.mjs')],
        { cwd: directory, encoding: 'utf8' },
      );
    assert.equal(
      check().status,
      0,
      'Empty operator-owned credentials are valid',
    );
    const lockFile = join(directory, 'mp-frontend/package.json');
    const lock = readFileSync(lockFile, 'utf8');
    writeFileSync(lockFile, lock.replaceAll('\n', '\r\n'));
    assert.equal(check().status, 0, 'Windows CRLF manifest is valid');
    writeFileSync(
      lockFile,
      JSON.stringify({ ...JSON.parse(lock), version: '0.0.0' }),
    );
    const stale = check();
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr, /version differs/);
    writeFileSync(lockFile, lock);
    for (const key of ['DB_PASSWORD', 'REDIS_PASSWORD']) {
      writeFileSync(
        example,
        original.replace(new RegExp(`^${key}=$`, 'm'), `${key}=already-filled`),
      );
      const result = check();
      assert.notEqual(result.status, 0, `${key} must fail the example gate`);
      assert.match(result.stderr, new RegExp(`${key} must be blank`));
    }
    writeFileSync(example, original);
    const production = join(directory, 'deploy/go-production/.env.example');
    const template = readFileSync(production, 'utf8');
    for (const changed of [
      template + 'DB_PASSWORD=\n',
      template + 'EXTRA=\n',
      template.replace('DB_USER=', 'DB_USER=operator'),
      template.replace('REDIS_PASSWORD=', ''),
      template.replace('MP_CRM_IMAGE_TAG=', 'MP_CRM_IMAGE_TAG=latest'),
      template.replace('MP_CRM_IMAGE_REPOSITORY=', ''),
    ]) {
      writeFileSync(production, changed);
      assert.notEqual(check().status, 0);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
