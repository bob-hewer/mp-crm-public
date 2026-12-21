import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  changelogNotes,
  publish,
  publicationVersion,
  verifiedRun,
  verifyTag,
} from './publish-release.mjs';
import { releaseChannel } from './version.mjs';
import { deploymentName, sha256 } from './deployment-artifact.mjs';

const head = 'a'.repeat(40);
const digest = `sha256:${'b'.repeat(64)}`;
const differentDigest = `sha256:${'c'.repeat(64)}`;
const image = 'ghcr.io/example/crm';
const ci = {
  id: 10,
  run_attempt: 1,
  head_sha: head,
  head_branch: 'main',
  event: 'workflow_dispatch',
  status: 'completed',
  conclusion: 'success',
};
const notes = '### Added\n\n- Include the first public build.\n';

function manifestFiles(version) {
  return {
    'package.json': JSON.stringify({ version }),
    'mp-frontend/package.json': JSON.stringify({ version }),
    'CHANGELOG.md': `# Changelog\n\n## ${version} - 2026-12-03\n\n${notes}\n## 0.0.1\n\n- An unrelated release.\n`,
  };
}

function fixture(overrides = {}) {
  const version = overrides.version ?? '0.1.0-alpha.1';
  const tag = `v${version}`;
  const publishedRelease = {
    id: 1,
    tag_name: tag,
    draft: false,
    prerelease: releaseChannel(version) !== 'latest',
    body: notes,
    name: `MP CRM ${version}`,
    assets: [],
    html_url: `https://github.com/example/crm/releases/tag/${tag}`,
  };
  const writes = [];
  let remoteTag = overrides.tag ?? '';
  let published = overrides.release;
  const listedRelease = structuredClone(published);
  let failCreate = overrides.failCreate;
  let failUpload = overrides.failUpload;
  let incompleteAssetsReads = overrides.incompleteAssetsReads ?? 0;
  let unavailableReleaseReads = overrides.unavailableReleaseReads ?? 0;
  let pendingPublicationReads = overrides.pendingPublicationReads ?? 0;
  const tags = new Map(overrides.tags);
  const files = { ...manifestFiles(version), ...overrides.files };
  function run(command, args) {
    const key = args.join(' ');
    if (command === 'docker' && args[2] === 'inspect') {
      const ref = args[3];
      const result = ref === `${image}@${digest}` ? digest : tags.get(ref);
      if (result) return JSON.stringify({ digest: result });
      throw Object.assign(new Error('missing manifest'), {
        stderr: 'manifest unknown',
      });
    }
    if (command === 'docker' && args[2] === 'create') {
      const ref = args[args.indexOf('--tag') + 1];
      assert.equal(args.at(-1), `${image}@${digest}`);
      writes.push(ref);
      tags.set(ref, digest);
      return '';
    }
    if (command === 'git') {
      if (key === 'branch --show-current') return overrides.branch ?? 'main';
      if (key === 'status --porcelain') return overrides.dirty ?? '';
      if (key === 'rev-parse HEAD') return head;
      if (key === 'remote get-url origin')
        return 'https://github.com/example/crm.git';
      if (args[0] === 'ls-files' || args[0] === 'tag') return '';
      if (args[0] === 'ls-remote') return remoteTag;
      if (args[0] === 'push') {
        writes.push(key);
        remoteTag = `${head}\trefs/tags/${tag}`;
        return '';
      }
    }
    if (command === 'gh') {
      if (args[0] === 'run' && args[1] === 'download') {
        assert.equal(
          args[args.indexOf('--name') + 1],
          `release-artifact-${head}-1`,
        );
        const testedDigest = overrides.artifactDigest ?? digest;
        const directory = args[args.indexOf('--dir') + 1];
        const name = deploymentName(version);
        const content = Buffer.from('exact fixture archive');
        const checksum = sha256(content);
        writeFileSync(
          join(directory, name),
          overrides.corruptArchive ? 'mismatch' : content,
        );
        writeFileSync(
          join(directory, `${name}.sha256`),
          `${checksum.slice(7)}  ${name}\n`,
        );
        writeFileSync(
          join(directory, 'release-artifact.json'),
          JSON.stringify({
            commit: overrides.artifactHead ?? head,
            version,
            digest: testedDigest,
            candidate: `${image}@${testedDigest}`,
            deployment: { name, checksum },
          }),
        );
        return '';
      }
      const path = args.at(-1);
      const method = args.includes('--method')
        ? args[args.indexOf('--method') + 1]
        : 'GET';
      if (method === 'POST' && path === 'repos/example/crm/releases') {
        const body = JSON.parse(
          readFileSync(args[args.indexOf('--input') + 1], 'utf8'),
        );
        assert.equal(body.tag_name, tag);
        assert.equal(body.target_commitish, head);
        assert.equal(body.name, publishedRelease.name);
        assert.equal(body.body, notes);
        assert.equal(body.prerelease, publishedRelease.prerelease);
        assert.equal(body.draft, true);
        writes.push(`draft:${tag}`);
        if (failCreate) {
          failCreate = false;
          throw new Error('network failure after tag');
        }
        published = { ...publishedRelease, draft: true };
        return JSON.stringify(published);
      }
      if (
        method === 'POST' &&
        path.startsWith(
          'https://uploads.github.com/repos/example/crm/releases/1/assets?',
        )
      ) {
        if (failUpload) {
          failUpload = false;
          throw new Error('network failure uploading asset');
        }
        const file = args[args.indexOf('--input') + 1];
        const content = readFileSync(file);
        const name = new URL(path).searchParams.get('name');
        assert.equal(name, basename(file));
        assert.ok(args.includes('Content-Type: application/octet-stream'));
        assert.ok(args.includes(`Content-Length: ${content.length}`));
        writes.push(`upload:${name}`);
        const asset = {
          name,
          digest: overrides.corruptUploadedAsset
            ? differentDigest
            : sha256(content),
        };
        published.assets.push(asset);
        return JSON.stringify(asset);
      }
      if (path === 'repos/example/crm/releases/1') {
        if (method === 'PATCH') {
          const body = JSON.parse(
            readFileSync(args[args.indexOf('--input') + 1], 'utf8'),
          );
          assert.equal(body.tag_name, tag);
          assert.equal(body.draft, false);
          assert.equal(
            body.make_latest,
            publishedRelease.prerelease ? 'false' : 'true',
          );
          assert.equal(published.assets.length, 3);
          writes.push(`release:${tag}`);
          published = { ...published, draft: false };
          return JSON.stringify(published);
        }
        assert.equal(method, 'GET');
        if (unavailableReleaseReads > 0) {
          unavailableReleaseReads--;
          throw Object.assign(new Error('release not visible yet'), {
            stderr: 'gh: Not Found (HTTP 404)',
          });
        }
        if (pendingPublicationReads > 0 && !published.draft) {
          pendingPublicationReads--;
          return JSON.stringify({ ...published, draft: true });
        }
        if (
          incompleteAssetsReads > 0 &&
          published.draft &&
          published.assets.length === 3
        ) {
          incompleteAssetsReads--;
          return JSON.stringify({ ...published, assets: [] });
        }
        return JSON.stringify(published);
      }
      if (path.endsWith('git/ref/heads/main'))
        return JSON.stringify({
          object: { sha: overrides.remoteHead ?? head },
        });
      if (path.includes('workflows/ci.yml/runs'))
        return JSON.stringify({ workflow_runs: overrides.runs ?? [ci] });
      if (path.endsWith('/actions/runs/10/attempts/1'))
        return JSON.stringify(overrides.attempt ?? ci);
      if (path.includes('/attempts/1/jobs?'))
        return JSON.stringify({
          jobs: [{ name: 'image', conclusion: overrides.job ?? 'success' }],
        });
      if (path.endsWith('releases?per_page=100')) {
        const release = overrides.staleReleaseList ? listedRelease : published;
        return JSON.stringify([release ? [release] : []]);
      }
      if (path.endsWith('releases/latest'))
        return JSON.stringify({ tag_name: overrides.latest ?? tag });
    }
    throw new Error(`Unexpected command: ${command} ${key}`);
  }
  return { run, read: (path) => files[path], writes, publishedRelease };
}

test('publication checks semver in the product and frontend manifests', () => {
  const version = '0.1.0-alpha.1';
  const { read } = fixture({ version });
  assert.equal(publicationVersion(read), version);
  assert.throws(
    () =>
      publicationVersion((path) =>
        path === 'mp-frontend/package.json'
          ? JSON.stringify({ version: '0.1.0-alpha.2' })
          : read(path),
      ),
    /version differs/,
  );
});

test('release notes derive from the exact canonical changelog section', () => {
  const { read } = fixture();
  assert.deepEqual(
    changelogNotes(read('CHANGELOG.md'), '0.1.0-alpha.1', 'example/crm'),
    {
      title: 'MP CRM 0.1.0-alpha.1',
      body: notes,
    },
  );
  assert.throws(
    () =>
      changelogNotes(
        '## Unreleased\n\n- Change\n',
        '0.1.0-alpha.1',
        'example/crm',
      ),
    /changelog/i,
  );
  assert.throws(
    () =>
      changelogNotes(
        '## 0.1.0-alpha.1\n\n### Added\n',
        '0.1.0-alpha.1',
        'example/crm',
      ),
    /describe changes/,
  );
});

test('release notes link to the tagged guide and preserve other destinations', () => {
  const version = '0.1.0-alpha.5';
  const references =
    '[web](https://example.com/docs) [section](#added) [mail](mailto:dev@example.com)';
  const source = `## ${version}\n\n- [Upgrade](deploy/INSTALL.md#update) and [notes](./README.md). ${references}\n`;
  const base = 'https://github.com/example/crm/blob/v0.1.0-alpha.5';
  assert.equal(
    changelogNotes(source, version, 'example/crm').body,
    `- [Upgrade](${base}/deploy/INSTALL.md#update) and [notes](${base}/README.md). ${references}\n`,
  );
});

test('annotated Git tags must reference the exact commit', () => {
  assert.equal(
    verifyTag(
      `object refs/tags/v1.1.3\n${head} refs/tags/v1.1.3^{}`,
      'v1.1.3',
      head,
    ),
    true,
  );
  assert.throws(
    () => verifyTag('wrong refs/tags/v1.1.3', 'v1.1.3', head),
    /different commit/,
  );
});

test('only the newest manually dispatched successful main run for that SHA authorizes the release', () => {
  assert.equal(verifiedRun([ci], head), ci);
  for (const other of [
    { ...ci, id: 11, status: 'in_progress' },
    { ...ci, event: 'pull_request' },
    { ...ci, head_sha: 'other' },
    { ...ci, head_branch: 'develop' },
  ])
    assert.throws(
      () => verifiedRun(other.id === 11 ? [ci, other] : [other], head),
      /not successful/,
    );
});

test('failed preflight leaves Git tags, images and releases untouched', () => {
  for (const overrides of [
    { branch: 'develop' },
    { dirty: ' M file' },
    { remoteHead: 'other' },
    { runs: [] },
    { job: 'skipped' },
    { artifactHead: 'e'.repeat(40) },
    { artifactDigest: differentDigest },
    { corruptArchive: true },
    { tag: 'other refs/tags/v0.1.0-alpha.1' },
    { tags: [[`${image}:0.1.0-alpha.1`, differentDigest]] },
    { files: { 'CHANGELOG.md': '' } },
  ]) {
    const scenario = fixture(overrides);
    assert.throws(() => publish(scenario));
    assert.deepEqual(scenario.writes, []);
  }
});

test('alpha gets immutable version artifacts, prerelease status and no channel update', () => {
  const scenario = fixture();
  assert.equal(publish(scenario), scenario.publishedRelease.html_url);
  assert.deepEqual(
    scenario.writes.filter((call) => !call.startsWith('upload:')),
    [
      `${image}:0.1.0-alpha.1`,
      `push origin ${head}:refs/tags/v0.1.0-alpha.1`,
      'draft:v0.1.0-alpha.1',
      'release:v0.1.0-alpha.1',
    ],
  );
  assert.equal(publish(scenario), scenario.publishedRelease.html_url);
  assert.equal(scenario.writes.length, 7);
});

test('a failed GitHub Release can resume with existing exact version artifacts', () => {
  const scenario = fixture({ failCreate: true });
  assert.throws(() => publish(scenario), /network failure/);
  assert.equal(publish(scenario), scenario.publishedRelease.html_url);
  assert.equal(
    scenario.writes.filter((call) => call.startsWith('push ')).length,
    1,
  );
  assert.equal(
    scenario.writes.filter((call) => call === `${image}:0.1.0-alpha.1`).length,
    1,
  );
});

test('a failed upload leaves a draft and retries the same verified assets', () => {
  const scenario = fixture({ failUpload: true });
  assert.throws(() => publish(scenario), /network failure uploading asset/);
  assert.equal(
    scenario.writes.filter((call) => call.startsWith('release:')).length,
    0,
  );
  assert.equal(publish(scenario), scenario.publishedRelease.html_url);
  assert.equal(
    scenario.writes.filter((call) => call.startsWith('draft:')).length,
    1,
  );
  assert.equal(
    scenario.writes.filter((call) => call.startsWith('upload:')).length,
    3,
  );
});

test('beta and stable release channel updates follow successful GitHub publication', () => {
  for (const [version, channel] of [
    ['0.1.0', 'beta'],
    ['1.0.0', 'latest'],
  ]) {
    const scenario = fixture({ version });
    assert.equal(publish(scenario), scenario.publishedRelease.html_url);
    assert.deepEqual(scenario.writes.slice(-2), [
      `release:v${version}`,
      `${image}:${channel}`,
    ]);
  }
});

test('a pinned attempt can resume exact publication after a newer verification run', () => {
  const scenario = fixture({
    runs: [ci, { ...ci, id: 11, status: 'in_progress' }],
  });
  assert.throws(() => publish(scenario), /not successful/);
  assert.equal(
    publish({ ...scenario, validationRun: '10:1' }),
    scenario.publishedRelease.html_url,
  );
  for (const validationRun of ['1:1', '10:invalid'])
    assert.throws(
      () => publish({ ...scenario, validationRun }),
      /Selected run|RUN_ID:ATTEMPT/,
    );
  assert.throws(
    () =>
      publish({
        ...fixture({ attempt: { ...ci, head_sha: 'wrong' } }),
        validationRun: '10:1',
      }),
    /not successful/,
  );
});

test('publication survives a stale release list after draft creation', () => {
  const scenario = fixture({ staleReleaseList: true });
  assert.equal(publish(scenario), scenario.publishedRelease.html_url);
});

test('an existing draft survives a stale asset list without being recreated', () => {
  const release = { ...fixture().publishedRelease, draft: true };
  const scenario = fixture({
    release,
    tag: `${head} refs/tags/v0.1.0-alpha.1`,
    tags: [[`${image}:0.1.0-alpha.1`, digest]],
    staleReleaseList: true,
  });
  assert.equal(publish(scenario), scenario.publishedRelease.html_url);
  assert.equal(
    scenario.writes.filter((call) => call.startsWith('draft:')).length,
    0,
  );
  assert.equal(
    scenario.writes.filter((call) => call.startsWith('upload:')).length,
    3,
  );
});

test('publication waits for uploaded assets to become visible by release ID', () => {
  const scenario = fixture({ incompleteAssetsReads: 1 });
  assert.equal(publish(scenario), scenario.publishedRelease.html_url);
  assert.equal(
    scenario.writes.filter((call) => call.startsWith('upload:')).length,
    3,
  );
});

test('publication retries a temporarily unavailable release read', () => {
  const scenario = fixture({ unavailableReleaseReads: 1 });
  assert.equal(publish(scenario), scenario.publishedRelease.html_url);
});

test('missing or mismatched installation assets never publish the draft', () => {
  for (const [overrides, error] of [
    [{ incompleteAssetsReads: 10 }, /GitHub release state is not ready/],
    [
      { corruptUploadedAsset: true },
      /Release asset .* differs from CI evidence/,
    ],
  ]) {
    const scenario = fixture(overrides);
    assert.throws(() => publish(scenario), error);
    assert.equal(
      scenario.writes.filter((call) => call.startsWith('upload:')).length,
      3,
    );
    assert.equal(
      scenario.writes.filter((call) => call.startsWith('release:')).length,
      0,
    );
  }
});

test('publication waits for the published state without repeating the mutation', () => {
  const scenario = fixture({ pendingPublicationReads: 1 });
  assert.equal(publish(scenario), scenario.publishedRelease.html_url);
  assert.equal(
    scenario.writes.filter((call) => call.startsWith('release:')).length,
    1,
  );
});
