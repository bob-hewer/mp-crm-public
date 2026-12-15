import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  candidateReference,
  recordCandidate,
  verifyCandidate,
} from './release-artifact.mjs';

const repository = 'ghcr.io/example/mp-crm';
const digest = `sha256:${'b'.repeat(64)}`;
const commit = 'a'.repeat(40);
const reference = `${repository}@${digest}`;

test('candidate verification pulls the immutable digest and tests that exact production bundle', () => {
  const calls = [];
  const run = (command, args) => {
    calls.push([command, ...args]);
    if (args.includes('inspect'))
      return JSON.stringify([
        {
          Id: 'image-id',
          Config: {
            Labels: {
              'org.opencontainers.image.revision': commit,
              'org.opencontainers.image.version': '0.1.0-alpha.2',
            },
          },
          RepoDigests: [reference],
        },
      ]);
    return '';
  };
  assert.deepEqual(verifyCandidate(run, reference, commit), {
    commit,
    reference,
    imageId: 'image-id',
  });
  assert.equal(calls[0].join(' '), `docker pull ${reference}`);
  assert.ok(calls.at(-1).includes(reference));
  assert.ok(calls.at(-1).includes('none'));
  for (const check of ['mpcrm version', 'web/index.html', 'caddy validate'])
    assert.ok(calls.at(-1).join(' ').includes(check));
  assert.throws(
    () => verifyCandidate(run, `${repository}:latest`, commit),
    /exact candidate/,
  );
  assert.throws(
    () =>
      verifyCandidate(
        (command, args) =>
          args.includes('inspect')
            ? JSON.stringify([
                {
                  Config: {
                    Labels: { 'org.opencontainers.image.revision': 'wrong' },
                  },
                },
              ])
            : '',
        reference,
        commit,
      ),
    /does not match/,
  );
});

test('records the exact digest without building or replacing a tag', () => {
  const calls = [];
  const run = (command, args) => {
    calls.push([command, ...args]);
    return JSON.stringify({ digest });
  };
  assert.deepEqual(recordCandidate(run, repository, digest, commit), {
    commit,
    candidate: reference,
    digest,
  });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('inspect') && calls[0].includes(reference));
  assert.throws(
    () =>
      recordCandidate(
        () => JSON.stringify({ digest: `sha256:${'c'.repeat(64)}` }),
        repository,
        digest,
        commit,
      ),
    /digest changed/,
  );
  assert.throws(() => candidateReference(repository, 'latest'), /immutable/);
});
