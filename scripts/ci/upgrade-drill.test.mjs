import assert from 'node:assert/strict';
import { test } from 'node:test';
import { upgradeQualification } from './upgrade-drill.mjs';

const previous = (tag) => ({
  tag,
  publishedAt: '2026-10-07T19:30:20Z',
  commit: 'a'.repeat(40),
  image: `ghcr.io/example/crm@sha256:${'b'.repeat(64)}`,
  digest: `sha256:${'b'.repeat(64)}`,
});

test('qualifying the first Compose protocol release does not launch a legacy image', () => {
  for (const old of [
    null,
    previous('v0.1.0-alpha.1'),
    previous('v0.1.0-alpha.2'),
  ]) {
    assert.match(
      upgradeQualification('0.1.0-alpha.3', old),
      /deployment protocol/,
    );
  }
});

test('qualifying later releases requires a data-preserving bidirectional matrix', () => {
  for (const old of [
    null,
    previous('v0.1.0-alpha.1'),
    previous('v0.1.0-alpha.3'),
  ]) {
    assert.throws(
      () => upgradeQualification('0.1.0-alpha.4', old),
      /both directions/,
    );
  }
});
