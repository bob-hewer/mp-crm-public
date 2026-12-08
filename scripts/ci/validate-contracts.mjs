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
const file = '.env.example';
const content = readFileSync(file, 'utf8');
assert.ok(!content.includes('\r'), `${file}: expected LF`);
const keys = new Set();
for (const line of content.split('\n')) {
  if (!line || line.startsWith('#')) continue;
  const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
  assert.ok(match, `${file}: malformed setting`);
  const [, key, value] = match;
  assert.ok(value === '', `${file}: ${key} must be blank`);
  assert.ok(!keys.has(key), `${file}: duplicate ${key}`);
  keys.add(key);
}
assert.ok(keys.has('MP_CRM_IMAGE'), `${file}: missing MP_CRM_IMAGE`);
console.info(
  `Python/Vue contracts and example credentials verified (${version})`,
);
