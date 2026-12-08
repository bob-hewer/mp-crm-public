import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  previousRelease,
  resolvePreviousRelease,
  validatePreviousRelease,
} from './previous-release.mjs';

const release = (tag_name, extra = {}) => ({
  tag_name,
  draft: false,
  prerelease: false,
  published_at: '2026-10-07T19:30:20Z',
  ...extra,
});
const commit = 'a'.repeat(40);
const digest = `sha256:${'b'.repeat(64)}`;

test('upgrade starts at the immediately previous published stable version, regardless of ancient baseline or API order', () => {
  const releases = [
    release('v1.0.0'),
    release('v1.4.2'),
    release('v1.4.4'),
    release('v1.4.3'),
    release('v1.4.5-rc.1', { prerelease: true }),
    release('v1.4.6', { draft: true }),
  ];
  assert.equal(previousRelease(releases, '1.4.4').tag_name, 'v1.4.3');
  assert.throws(() => previousRelease(releases, '1.4.3'), /older than/);
  assert.equal(previousRelease([], '0.1.0-alpha.1'), null);
  assert.equal(
    previousRelease(
      [
        release('v0.1.0', { prerelease: true }),
        release('v0.2.0-beta.1', { prerelease: true }),
      ],
      '0.2.0-rc.1',
    ).tag_name,
    'v0.1.0',
  );
});

test('previous release resolves real published metadata, peeled remote tag, ancestor and immutable image digest', () => {
  const calls = [];
  const run = (command, args) => {
    calls.push([command, ...args]);
    if (command === 'gh')
      return JSON.stringify([[release('v1.4.2')], [release('v1.4.3')]]);
    if (args[0] === 'ls-remote')
      return `${'c'.repeat(40)} refs/tags/v1.4.3\n${commit} refs/tags/v1.4.3^{}`;
    if (command === 'docker') return JSON.stringify({ digest });
    return '';
  };
  const result = resolvePreviousRelease(run, 'example/crm', '1.4.4');
  assert.equal(result.commit, commit);
  assert.equal(result.tag, 'v1.4.3');
  assert.equal(result.image, `ghcr.io/example/crm@${digest}`);
  assert.ok(
    calls.some(
      (call) =>
        call.join(' ') === `git merge-base --is-ancestor ${commit} HEAD`,
    ),
  );
  assert.equal(validatePreviousRelease(result), result);
  assert.throws(
    () =>
      validatePreviousRelease({
        ...result,
        image: 'ghcr.io/example/crm:latest',
      }),
    /Invalid recorded/,
  );
  assert.throws(
    () =>
      resolvePreviousRelease(
        (command, args) =>
          command === 'gh' ? JSON.stringify([[release('v1.4.3')]]) : '',
        'example/crm',
        '1.4.4',
      ),
    /no exact remote commit/,
  );
  assert.equal(
    resolvePreviousRelease(
      (command) => {
        assert.equal(command, 'gh');
        return '[[]]';
      },
      'example/crm',
      '0.1.0-alpha.1',
    ),
    null,
  );
});

test('the first published alpha is a forward upgrade base until a stable base exists', () => {
  const alpha = release('v0.1.0-alpha.1', { prerelease: true });
  const stable = release('v0.1.0', { prerelease: true });
  const otherAlpha = release('v0.1.0-alpha.2', { prerelease: true });
  assert.equal(previousRelease([alpha, otherAlpha], '0.1.0-alpha.1'), null);
  assert.equal(previousRelease([alpha, otherAlpha], '0.1.0-alpha.2'), alpha);
  assert.equal(previousRelease([alpha, otherAlpha], '0.1.0'), alpha);
  assert.equal(previousRelease([alpha, stable], '0.1.1'), stable);
  assert.equal(previousRelease([{ ...alpha, draft: true }], '0.1.0'), null);
  assert.equal(
    validatePreviousRelease({
      tag: alpha.tag_name,
      publishedAt: alpha.published_at,
      commit,
      image: `ghcr.io/example/crm@${digest}`,
      digest,
    }).tag,
    alpha.tag_name,
  );
});
