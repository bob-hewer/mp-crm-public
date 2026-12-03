import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  compareVersions,
  nextVersion,
  pythonVersion,
  releaseChannel,
} from './version.mjs';

test('publication increments reset subordinate version parts', () => {
  assert.equal(nextVersion('1.4.7', 'major'), '2.0.0');
  assert.equal(nextVersion('1.4.7', 'minor'), '1.5.0');
  assert.equal(nextVersion('1.4.7', 'patch'), '1.4.8');
  assert.equal(nextVersion('0.1.0', 'major'), '1.0.0');
});
test('invalid versions and publication kinds fail', () => {
  assert.throws(() => nextVersion('1.0', 'patch'));
  assert.throws(() => nextVersion('1.0.0', 'hotfix'));
});

test('pre-release versions compare numerically and use the equivalent PEP 440 spelling', () => {
  assert.equal(pythonVersion('0.1.0-alpha.1'), '0.1.0a1');
  assert.equal(pythonVersion('0.1.0-beta.12'), '0.1.0b12');
  assert.equal(pythonVersion('1.0.0-rc.2'), '1.0.0rc2');
  assert.equal(pythonVersion('1.0.0'), '1.0.0');
  assert.ok(compareVersions('0.1.0-alpha.10', '0.1.0-alpha.2') > 0);
  assert.ok(compareVersions('0.1.0-beta.1', '0.1.0-rc.1') < 0);
  assert.ok(compareVersions('0.1.0-rc.1', '0.1.0') < 0);
  assert.ok(compareVersions('0.10.0', '0.2.0') > 0);
  for (const invalid of [
    '01.0.0',
    '0.1.0-alpha.0',
    '0.1.0-dev.1',
    '0.1.0+build',
  ]) {
    assert.throws(() => pythonVersion(invalid), /Invalid product version/);
  }
});

test('only unsuffixed versions update distribution channels', () => {
  assert.equal(releaseChannel('0.1.0-alpha.1'), null);
  assert.equal(releaseChannel('0.1.0'), 'beta');
  assert.equal(releaseChannel('1.0.0'), 'latest');
});
