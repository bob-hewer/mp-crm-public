import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { imageDigest } from './publish-release.mjs';
import { compareVersions, parseVersion } from './version.mjs';

const version = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const compare = (a, b) => compareVersions(a.slice(1), b.slice(1));
export const initialPublicAlpha = 'v0.1.0-alpha.1';

export function previousRelease(releases, candidateVersion) {
  parseVersion(candidateVersion);
  const candidateTag = `v${candidateVersion}`;
  const publicReleases = releases.filter(
    (release) =>
      !release.draft &&
      version.test(release.tag_name) &&
      (release.tag_name.startsWith('v0.') || !release.prerelease) &&
      release.published_at,
  );
  if (
    publicReleases.some(
      (release) => compare(release.tag_name, candidateTag) > 0,
    )
  )
    throw new Error(
      'Candidate version is older than an already published release',
    );
  const previousStable = publicReleases
    .filter((release) => compare(release.tag_name, candidateTag) < 0)
    .sort((a, b) => compare(b.tag_name, a.tag_name))[0];
  return (
    previousStable ??
    releases.find(
      (release) =>
        !release.draft &&
        release.published_at &&
        release.tag_name === initialPublicAlpha &&
        compare(initialPublicAlpha, candidateTag) < 0,
    ) ??
    null
  );
}

export function publishedReleaseRecords(run, repository) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository))
    throw new Error('Invalid repository');
  const pages = JSON.parse(
    run('gh', [
      'api',
      '--paginate',
      '--slurp',
      `repos/${repository}/releases?per_page=100`,
    ]),
  );
  return pages.flat();
}

export function resolvePublishedRelease(run, repository, previous) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository))
    throw new Error('Invalid repository');
  if (
    typeof previous.tag_name !== 'string' ||
    !previous.tag_name.startsWith('v')
  )
    throw new Error('Invalid published release tag');
  parseVersion(previous.tag_name.slice(1));
  const output = run('git', [
    'ls-remote',
    '--tags',
    'origin',
    `refs/tags/${previous.tag_name}`,
    `refs/tags/${previous.tag_name}^{}`,
  ]);
  const refs = new Map(
    output
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => line.trim().split(/\s+/).reverse()),
  );
  const commit =
    refs.get(`refs/tags/${previous.tag_name}^{}`) ??
    refs.get(`refs/tags/${previous.tag_name}`);
  if (!/^[a-f0-9]{40}$/.test(commit ?? ''))
    throw new Error('Published release has no exact remote commit');
  run('git', ['merge-base', '--is-ancestor', commit, 'HEAD']);
  const image = `ghcr.io/${repository.toLowerCase()}`;
  const digest = imageDigest(run, `${image}:${previous.tag_name.slice(1)}`);
  return {
    tag: previous.tag_name,
    publishedAt: previous.published_at,
    commit,
    image: `${image}@${digest}`,
    digest,
  };
}

export function resolvePreviousRelease(run, repository, candidateVersion) {
  const previous = previousRelease(
    publishedReleaseRecords(run, repository),
    candidateVersion,
  );
  return previous ? resolvePublishedRelease(run, repository, previous) : null;
}

export function validatePreviousRelease(value) {
  if (
    typeof value?.tag !== 'string' ||
    !value.tag.startsWith('v') ||
    !/^[a-f0-9]{40}$/.test(value.commit ?? '') ||
    !/^ghcr\.io\/[a-z0-9_.-]+\/[a-z0-9_.-]+@sha256:[a-f0-9]{64}$/.test(
      value.image ?? '',
    ) ||
    value.image.split('@')[1] !== value.digest ||
    !Number.isFinite(Date.parse(value.publishedAt))
  )
    throw new Error('Invalid recorded previous-release evidence');
  try {
    parseVersion(value.tag.slice(1));
  } catch (cause) {
    throw new Error('Invalid recorded previous-release evidence', { cause });
  }
  return value;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const run = (command, args) =>
    execFileSync(command, args, {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
  const origin = run('git', ['remote', 'get-url', 'origin']).trim();
  const repository = origin.match(
    /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?$/,
  )?.[1];
  const candidateVersion = JSON.parse(
    readFileSync('package.json', 'utf8'),
  ).version;
  const result = resolvePreviousRelease(run, repository, candidateVersion);
  if (process.argv[2])
    writeFileSync(process.argv[2], JSON.stringify(result, null, 2) + '\n');
  console.info(JSON.stringify(result));
}
