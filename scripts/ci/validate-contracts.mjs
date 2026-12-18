import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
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
for (const path of tracked.filter(
  (path) => path.endsWith('.sh') && existsSync(path),
))
  assert.ok(
    !readFileSync(path, 'utf8').includes('\r'),
    path + ': shell files require LF',
  );

const version = publicationVersion((file) => readFileSync(file, 'utf8'));
const devDefaults = {
  DB_HOST: 'db',
  DB_PORT: '5432',
  DB_NAME: 'mpcrm',
  DB_USER: 'mpcrm',
  REDIS_HOST: 'redis',
  REDIS_PORT: '6379',
  MP_CRM_HOST: 'localhost',
  HTTP_PORT: '3200',
};
function verifyTemplate(file, required, defaults = {}) {
  const content = readFileSync(file, 'utf8');
  assert.ok(!content.includes('\r'), file + ': expected LF');
  const keys = new Set();
  for (const line of content.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    assert.ok(match, file + ': malformed setting');
    const [, key, value] = match;
    assert.ok(
      value === (defaults[key] ?? ''),
      file + ': ' + key + ' must be blank or use its approved local value',
    );
    assert.ok(!keys.has(key), file + ': duplicate ' + key);
    assert.ok(
      required.includes(key) || Object.hasOwn(defaults, key),
      file + ': unexpected ' + key,
    );
    keys.add(key);
  }
  for (const key of required)
    assert.ok(keys.has(key), file + ': missing ' + key);
}
verifyTemplate('.env.example', ['DB_PASSWORD', 'REDIS_PASSWORD'], devDefaults);
verifyTemplate('deploy/go-production/.env.example', [
  'COMPOSE_PROJECT_NAME',
  'MP_CRM_IMAGE_REPOSITORY',
  'MP_CRM_IMAGE_TAG',
  'DB_NAME',
  'DB_USER',
  'DB_PASSWORD',
  'REDIS_PASSWORD',
  'MP_CRM_HOST',
  'HTTP_TRUSTED_ORIGIN',
]);
console.info(
  'Go/React release and environment contracts verified (' + version + ')',
);
