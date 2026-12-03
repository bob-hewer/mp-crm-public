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
import { pythonVersion, releaseChannel } from './version.mjs';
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
  const python = pythonVersion(version);
  return {
    'package.json': JSON.stringify({ version }),
    'app/package.json': JSON.stringify({ version }),
    'app/server/pyproject.toml': `version = "${python}"\r\n`,
    'app/server/uv.lock': `[[package]]\nname = "mp-crm-server"\nversion = "${python}"\n`,
    'CHANGELOG.md': `# Changelog\n\n## ${version} - 2026-12-03\n\n${notes}\n## 0.0.1\n\n- An unrelated release.\n`,
  };
}

function fixture(overrides = {}) {
  const version = overrides.version ?? '0.1.0-alpha.1';
  const tag = `v${version}`;
  const publishedRelease = {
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
  let failCreate = overrides.failCreate;
  let failUpload = overrides.failUpload;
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
      if (args[0] === 'release') {
        if (args[1] === 'create') {
          assert.equal(
            args[args.indexOf('--title') + 1],
            publishedRelease.name,
          );
          assert.equal(
            readFileSync(args[args.indexOf('--notes-file') + 1], 'utf8'),
            notes,
          );
          assert.equal(
            args.includes('--prerelease'),
            publishedRelease.prerelease,
          );
          assert.ok(args.includes('--draft'));
          writes.push(`draft:${tag}`);
          if (failCreate) {
            failCreate = false;
            throw new Error('network failure after tag');
          }
          published = { ...publishedRelease, draft: true };
        } else if (args[1] === 'upload') {
          if (failUpload) {
            failUpload = false;
            throw new Error('network failure uploading asset');
          }
          const name = basename(args[3]);
          writes.push(`upload:${name}`);
          published.assets.push({
            name,
            digest: sha256(readFileSync(args[3])),
          });
        } else {
          assert.equal(args.includes('--latest'), !publishedRelease.prerelease);
          assert.equal(published.assets.length, 3);
          writes.push(`release:${tag}`);
          published = { ...published, draft: false };
        }
        return '';
      }
      const path = args.at(-1);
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
      if (path.endsWith('releases?per_page=100'))
        return JSON.stringify([published ? [published] : []]);
      if (path.includes('releases/tags/')) return JSON.stringify(published);
      if (path.endsWith('releases/latest'))
        return JSON.stringify({ tag_name: overrides.latest ?? tag });
    }
    throw new Error(`Unexpected command: ${command} ${key}`);
  }
  return { run, read: (path) => files[path], writes, publishedRelease };
}

test('publication checks semver and PEP 440 in both manifests and the named lock package', () => {
  const version = '0.1.0-alpha.1';
  const { read } = fixture({ version });
  assert.equal(publicationVersion(read), version);
  assert.throws(
    () =>
      publicationVersion((path) =>
        path.endsWith('uv.lock')
          ? '[[package]]\nname = "other"\nversion = "0.1.0a1"'
          : read(path),
      ),
    /version differs/,
  );
});

test('release notes derive from the exact canonical changelog section', () => {
  const { read } = fixture();
  assert.deepEqual(changelogNotes(read('CHANGELOG.md'), '0.1.0-alpha.1'), {
    title: 'MP CRM 0.1.0-alpha.1',
    body: notes,
  });
  assert.throws(
    () => changelogNotes('## Unreleased\n\n- Change\n', '0.1.0-alpha.1'),
    /changelog/i,
  );
  assert.throws(
    () => changelogNotes('## 0.1.0-alpha.1\n\n### Added\n', '0.1.0-alpha.1'),
    /describe changes/,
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
