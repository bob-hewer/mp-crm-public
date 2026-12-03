import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { publicationVersion } from './publish-release.mjs';

const tracked = execFileSync(
  'git',
  ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
  { encoding: 'utf8' },
).split('\0');
assert.ok(
  !tracked.some((path) =>
    /^(core|client|modules|resources|tests|e2e)\//.test(path),
  ),
  'Legacy sources are still tracked',
);
for (const path of tracked.filter((path) => path.endsWith('.sh'))) {
  assert.ok(
    !readFileSync(path, 'utf8').includes('\r'),
    `${path}: shell files require LF`,
  );
}

const version = publicationVersion((file) => readFileSync(file, 'utf8'));
for (const file of ['.env.example', 'deploy/prod.env.example']) {
  const content = readFileSync(file, 'utf8');
  assert.ok(!content.includes('\r'), `${file}: expected LF`);
  const keys = new Set();
  const values = new Map();
  for (const line of content.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    assert.ok(match, `${file}: malformed setting`);
    const [, key, value] = match;
    assert.ok(!keys.has(key), `${file}: duplicate ${key}`);
    keys.add(key);
    values.set(key, value);
    if (/PASSWORD|TOKEN|SECRET|PRIVATE_KEY/.test(key)) {
      assert.ok(
        [
          '',
          'local_only',
          '[]',
          '{}',
          'replace-with-long-random-value',
        ].includes(value),
        `${file}: non-placeholder credential in ${key}`,
      );
    }
    if (key.endsWith('DATABASE_URL') && value !== '') {
      const url = new URL(value.replace('postgresql+psycopg:', 'postgresql:'));
      assert.ok(
        ['local_only', 'replace-with-url-encoded-password'].includes(
          url.password,
        ),
        `${file}: non-placeholder database credential`,
      );
    }
    assert.ok(
      !/gh[pousr]_[A-Za-z0-9]+|BEGIN.*PRIVATE KEY|AKIA[A-Z0-9]{16}/.test(value),
      `${file}: secret signature`,
    );
  }
  if (file.startsWith('deploy/')) {
    for (const key of [
      'POSTGRES_PASSWORD',
      'BOOTSTRAP_ADMIN_EMAIL',
      'BOOTSTRAP_ADMIN_PASSWORD',
    ]) {
      assert.equal(
        values.get(key),
        '',
        `${file}: ${key} must be operator-filled`,
      );
    }
  }
}
console.info(
  `Python/Vue contracts and example credentials verified (${version})`,
);
