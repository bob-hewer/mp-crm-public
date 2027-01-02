import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { deploymentName, sha256 } from './deployment-artifact.mjs';
import {
  composeTransitions,
  releaseCatalog,
  releaseCompatibility,
  runComposeTransitions,
  transitionInputs,
  upgradeQualification,
} from './upgrade-drill.mjs';

const v3 = '0.1.0-alpha.3';
const v4 = '0.1.0-alpha.4';
const v5 = '0.1.0-alpha.5';
const v6 = '0.1.0-alpha.6';
const v7 = '0.1.0-alpha.7';
const beta = '0.1.0-beta.1';
const catalog = (transitions, floor = v3) => ({
  format: 1,
  rollback_floor: floor,
  transitions,
});
const edge = (from, to, reversible = true) => ({
  from,
  to,
  forward: {},
  reverse: reversible ? {} : null,
});

test('the first Compose protocol release advertises no legacy rollback paths', () => {
  assert.deepEqual(upgradeQualification(v3, catalog([])), []);
  assert.deepEqual(upgradeQualification('0.1.0-alpha.2', catalog([])), []);
  assert.deepEqual(composeTransitions(v3, catalog([])), []);
});

test('the tag-only drill requires the exact two-way route and explicit empty migration plans', () => {
  const transition = {
    from: v3,
    to: v4,
    forward: { migrations: [] },
    reverse: { migrations: [] },
  };
  assert.deepEqual(composeTransitions(v4, catalog([transition])), [
    {
      source: v3,
      forward: v4,
      rollback: v3,
    },
  ]);
  for (const direction of ['forward', 'reverse']) {
    for (const plan of [{}, { migrations: ['change-storage'] }]) {
      assert.throws(
        () =>
          composeTransitions(
            v4,
            catalog([{ ...transition, [direction]: plan }]),
          ),
        /cannot run migrations/,
      );
    }
  }
  assert.throws(
    () => composeTransitions(v4, catalog([edge(v3, v4, false)])),
    /Unsupported Compose transition/,
  );
  assert.throws(
    () => composeTransitions(v5, catalog([transition, edge(v4, v5)])),
    /Unsupported Compose transition/,
  );
  assert.throws(
    () => composeTransitions(v5, catalog([], v5)),
    /Unsupported Compose transition/,
  );
});

test('alpha.5 qualifies both source archives and publishes a forward-only recovery plan', () => {
  const current = catalog(releaseCatalog().transitions.slice(0, 2));
  assert.deepEqual(composeTransitions(v5, current), [
    { source: v3, forward: v4, rollback: v3 },
    { source: v3, forward: v5, rollback: null },
    { source: v4, forward: v5, rollback: null },
  ]);
  const { transitions } = releaseCompatibility(v5, JSON.stringify(current));
  assert.equal(transitions[1].rollback, false);
  assert.deepEqual(transitions[1].forward, {
    migrations: ['alpha5-access-and-records'],
    backupRequired: true,
    recovery: 'restore-backup-and-file-stores',
  });
  for (const change of [
    { migrations: [] },
    { backupRequired: false },
    { recovery: 'change-image' },
  ]) {
    const invalid = structuredClone(current);
    Object.assign(invalid.transitions[1].forward, change);
    assert.throws(() => composeTransitions(v5, invalid), /Unexpected forward/);
  }
});

test('alpha.6 qualifies all sources and requires recovery even without a new schema migration', () => {
  const current = catalog(releaseCatalog().transitions.slice(0, 3));
  assert.deepEqual(composeTransitions(v6, current), [
    { source: v3, forward: v4, rollback: v3 },
    { source: v3, forward: v5, rollback: null },
    { source: v4, forward: v5, rollback: null },
    { source: v3, forward: v6, rollback: null },
    { source: v4, forward: v6, rollback: null },
    { source: v5, forward: v6, rollback: null },
  ]);
  const { transitions } = releaseCompatibility(v6, JSON.stringify(current));
  assert.deepEqual(transitions[2], {
    from: v5,
    to: v6,
    rollback: false,
    forward: {
      migrations: [],
      backupRequired: true,
      recovery: 'restore-backup-and-file-stores',
    },
  });
  for (const change of [
    { migrations: ['alpha5-access-and-records'] },
    { backupRequired: false },
    { recovery: 'change-image' },
  ]) {
    const invalid = structuredClone(current);
    Object.assign(invalid.transitions[2].forward, change);
    assert.throws(() => composeTransitions(v6, invalid), /Unexpected forward/);
  }
  current.transitions[2].reverse = { migrations: [] };
  assert.throws(
    () => composeTransitions(v6, current),
    /Unsupported Compose transition/,
  );
});

test('alpha.7 qualifies all sources and requires recovery without a new schema migration', () => {
  const current = catalog(releaseCatalog().transitions.slice(0, 4));
  assert.deepEqual(composeTransitions(v7, current), [
    { source: v3, forward: v4, rollback: v3 },
    { source: v3, forward: v5, rollback: null },
    { source: v4, forward: v5, rollback: null },
    { source: v3, forward: v6, rollback: null },
    { source: v4, forward: v6, rollback: null },
    { source: v5, forward: v6, rollback: null },
    { source: v3, forward: v7, rollback: null },
    { source: v4, forward: v7, rollback: null },
    { source: v5, forward: v7, rollback: null },
    { source: v6, forward: v7, rollback: null },
  ]);
  const { transitions } = releaseCompatibility(v7, JSON.stringify(current));
  assert.deepEqual(transitions[3], {
    from: v6,
    to: v7,
    rollback: false,
    forward: {
      migrations: [],
      backupRequired: true,
      recovery: 'restore-backup-and-file-stores',
    },
  });
  for (const change of [
    { migrations: ['alpha5-access-and-records'] },
    { backupRequired: false },
    { recovery: 'change-image' },
  ]) {
    const invalid = structuredClone(current);
    Object.assign(invalid.transitions[3].forward, change);
    assert.throws(() => composeTransitions(v7, invalid), /Unexpected forward/);
  }
  current.transitions[3].reverse = { migrations: [] };
  assert.throws(
    () => composeTransitions(v7, current),
    /Unsupported Compose transition/,
  );
});

test('the shipped deployment catalog ends at the manifest version', () => {
  const { version } = JSON.parse(
    readFileSync(new URL('../../package.json', import.meta.url)),
  );
  const current = releaseCatalog();
  assert.equal(current.transitions.at(-1).to, version);
  composeTransitions(version, current);
});

test('beta.2 qualifies all alpha sources and beta.1 with forward recovery', () => {
  const current = releaseCatalog();
  const version = '0.1.0-beta.2';
  assert.deepEqual(
    composeTransitions(version, current).filter(
      (route) => route.forward === version,
    ),
    [v3, v4, v5, v6, v7, beta].map((source) => ({
      source,
      forward: version,
      rollback: null,
    })),
  );
});

test('beta.1 qualifies every alpha source and requires the one-way catalog and task migration', () => {
  const previous = catalog(releaseCatalog().transitions.slice(0, 4));
  const forward = {
    migrations: ['beta1-postgres-catalog-and-task-reminders'],
    backupRequired: true,
    recovery: 'restore-backup-and-file-stores',
  };
  const current = catalog(releaseCatalog().transitions.slice(0, 5));
  assert.throws(() => composeTransitions(v7, current), /Invalid transition/);
  assert.throws(() => composeTransitions(beta, previous), /must reach/);
  assert.deepEqual(composeTransitions(beta, current), [
    ...composeTransitions(v7, previous),
    ...[v3, v4, v5, v6, v7].map((source) => ({
      source,
      forward: beta,
      rollback: null,
    })),
  ]);
  assert.deepEqual(
    releaseCompatibility(beta, JSON.stringify(current)).transitions.at(-1),
    {
      from: v7,
      to: beta,
      forward,
      rollback: false,
    },
  );
  for (const change of [
    { migrations: [] },
    { migrations: ['alpha5-access-and-records'] },
    { backupRequired: false },
    { recovery: 'change-image' },
  ]) {
    const invalid = structuredClone(current);
    Object.assign(invalid.transitions.at(-1).forward, change);
    assert.throws(
      () => composeTransitions(beta, invalid),
      /Unexpected forward/,
    );
  }
  current.transitions.at(-1).reverse = { migrations: [] };
  assert.throws(
    () => composeTransitions(beta, current),
    /Unsupported Compose transition/,
  );
});

test('qualification covers every forward and reverse pair, including a skipped intermediate', () => {
  const cases = upgradeQualification(v5, catalog([edge(v3, v4), edge(v4, v5)]));
  assert.deepEqual(cases, [
    { source: v3, forward: v4, rollback: v3 },
    { source: v3, forward: v5, rollback: v3 },
    { source: v3, forward: v5, rollback: v4 },
    { source: v4, forward: v5, rollback: null },
  ]);
});

test('forward-only edges and a raised rollback floor constrain matrix routes', () => {
  const edges = [edge(v3, v4), edge(v4, v5, false)];
  assert.deepEqual(upgradeQualification(v5, catalog(edges, v4)), [
    { source: v3, forward: v4, rollback: null },
    { source: v3, forward: v5, rollback: null },
    { source: v4, forward: v5, rollback: null },
  ]);
});

test('a later release may not silently omit its declared compatibility route', () => {
  assert.throws(() => upgradeQualification(v4, catalog([])), /must reach/);
  assert.throws(
    () => upgradeQualification(v4, catalog([edge(v3, v5)])),
    /Invalid transition/,
  );
  assert.throws(
    () => upgradeQualification(v4, catalog([edge(v3, v4), edge(v3, v4)])),
    /Duplicate transition/,
  );
  assert.throws(
    () => upgradeQualification(v5, catalog([edge(v3, v4), edge(v3, v5)])),
    /one linear release chain/,
  );
  assert.deepEqual(upgradeQualification(v5, catalog([], v5)), []);
});

test('historical preview images resolve only from matching published tags and immutable digests', () => {
  const commit = 'a'.repeat(40);
  const digest = `sha256:${'b'.repeat(64)}`;
  const tag = `v${v3}`;
  const firstPreview = {
    tag_name: tag,
    draft: false,
    prerelease: true,
    published_at: '2026-01-02T00:00:00Z',
  };
  const cases = upgradeQualification(v4, catalog([edge(v3, v4)]));
  const candidate = 'ghcr.io/example/crm@sha256:' + 'c'.repeat(64);
  const published = [firstPreview];
  const run = (command, args) => {
    if (command === 'git' && args[0] === 'remote')
      return 'https://github.com/example/crm.git';
    if (command === 'git' && args[0] === 'ls-remote') {
      assert.deepEqual(args.slice(3), [
        `refs/tags/${tag}`,
        `refs/tags/${tag}^{}`,
      ]);
      return `${commit}\trefs/tags/${tag}^{}`;
    }
    if (command === 'git' && args[0] === 'merge-base') {
      assert.deepEqual(args, ['merge-base', '--is-ancestor', commit, 'HEAD']);
      return '';
    }
    if (command === 'gh') return JSON.stringify([published]);
    assert.equal(command, 'docker');
    assert.equal(args[3], `ghcr.io/example/crm:${v3}`);
    return JSON.stringify({ digest });
  };
  const { images } = transitionInputs(run, candidate, v4, cases);
  assert.deepEqual(images.get(v3), {
    version: v3,
    tag,
    image: `ghcr.io/example/crm@${digest}`,
    digest,
    commit,
    publishedAt: firstPreview.published_at,
  });
  assert.equal(images.get(v4).image, candidate);
  published[0] = { ...firstPreview, draft: true };
  assert.throws(
    () => transitionInputs(run, candidate, v4, cases),
    /requires a published image/,
  );
});

function archiveFixture() {
  const repository = 'bob-hewer/mp-crm-public';
  const released = [v3, v4, v5, v6, v7];
  const candidate = 'ghcr.io/' + repository + '@sha256:' + 'b'.repeat(64);
  const cases = composeTransitions(
    beta,
    catalog(releaseCatalog().transitions.slice(0, 5)),
  );
  const files = new Map();
  const downloads = [];
  const lookups = [];
  const versions = released.map((version) => {
    const name = deploymentName(version);
    return {
      tag_name: 'v' + version,
      published_at: '2026-01-02T00:00:00Z',
      draft: false,
      prerelease: true,
      assets: [name, name + '.sha256', 'release-artifact.json'].map((file) => {
        const bytes = Buffer.from(version + '/' + file);
        files.set(
          `https://github.com/${repository}/releases/download/v${version}/${file}`,
          bytes,
        );
        return { name: file, digest: sha256(bytes) };
      }),
    };
  });
  const run = (command, args) => {
    if (command === 'git') {
      if (args[0] === 'remote')
        return 'https://github.com/' + repository + '.git';
      if (args[0] === 'ls-remote') return 'a'.repeat(40) + '\t' + args.at(-1);
      assert.equal(args[0], 'merge-base');
      return '';
    }
    if (command === 'gh') {
      lookups.push(args);
      return JSON.stringify([versions]);
    }
    if (command === 'docker')
      return JSON.stringify({ digest: 'sha256:' + 'c'.repeat(64) });
    assert.equal(command, 'curl');
    const url = args.at(-1);
    assert.ok(files.has(url), url);
    const target = args[args.indexOf('--output') + 1];
    downloads.push({ target, url });
    writeFileSync(target, files.get(url));
    return '';
  };
  return {
    versions,
    files,
    downloads,
    lookups,
    cases,
    exercise: (verify) =>
      runComposeTransitions(run, candidate, beta, cases, verify),
  };
}

test('the matrix uses one authenticated release listing and one verified file set per source', async () => {
  const { cases, exercise, downloads, files, lookups } = archiveFixture();
  const visited = [];
  const { images, evidence } = await exercise(
    (run, previous, next, route, assets) => {
      visited.push(route);
      assert.equal(previous.version, route.source);
      assert.equal(next.version, route.forward);
      assert.ok(existsSync(join(assets, deploymentName(route.source))));
      return { checked: true };
    },
  );
  assert.deepEqual(visited, cases);
  assert.deepEqual(lookups, [
    [
      'api',
      '--paginate',
      '--slurp',
      'repos/bob-hewer/mp-crm-public/releases?per_page=100',
    ],
  ]);
  assert.equal(downloads.length, 15);
  assert.deepEqual(
    new Set(downloads.map(({ url }) => url)),
    new Set(files.keys()),
  );
  assert.deepEqual(
    evidence,
    cases.map((route) => ({ ...route, checked: true })),
  );
  assert.ok(images.every((image) => !('assets' in image)));
  assert.ok(downloads.every(({ target }) => !existsSync(dirname(target))));
});

test('every source asset requires a unique trusted GitHub digest before use and on reuse', async () => {
  for (const index of [0, 1, 2]) {
    for (const issue of [
      'missing',
      'duplicate',
      'no digest',
      'changed',
      'cache',
    ]) {
      const { versions, files, downloads, exercise } = archiveFixture();
      const { assets } = versions[0];
      const file = assets[index];
      if (issue === 'missing') assets.splice(index, 1);
      if (issue === 'duplicate') assets.push(file);
      if (issue === 'no digest') delete file.digest;
      if (issue === 'changed')
        files.set([...files.keys()][index], Buffer.from('changed'));
      let calls = 0;
      await assert.rejects(
        exercise((run, source, next, route, directory) => {
          calls++;
          writeFileSync(join(directory, file.name), 'changed');
        }),
        /GitHub asset/,
      );
      assert.equal(calls, issue === 'cache' ? 1 : 0);
      assert.ok(downloads.every(({ target }) => !existsSync(dirname(target))));
    }
  }
});

test('publication metadata exposes declared boundaries, route support, and a digest of the complete catalog', () => {
  const bytes = JSON.stringify(
    catalog([edge(v3, v4), edge(v4, v5, false)], v4),
  );
  const metadata = releaseCompatibility(v5, bytes);
  assert.equal(metadata.format, 1);
  assert.equal(metadata.rollbackFloor, v4);
  assert.match(metadata.catalogDigest, /^sha256:[a-f0-9]{64}$/);
  assert.deepEqual(metadata.transitions, [
    { from: v3, to: v4, rollback: false },
    { from: v4, to: v5, rollback: false },
  ]);
  assert.notEqual(
    metadata.catalogDigest,
    releaseCompatibility(v5, bytes + '\n').catalogDigest,
  );
});
