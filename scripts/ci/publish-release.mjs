import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { compareVersions, pythonVersion, releaseChannel } from './version.mjs';
import { deploymentName, sha256 } from './deployment-artifact.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const requireState = (condition, message) => {
  if (!condition) throw new Error(message);
};

export function publicationVersion(read) {
  const version = JSON.parse(read('package.json')).version;
  const expectedPython = pythonVersion(version);
  const python = read('app/server/pyproject.toml')
    .replaceAll('\r\n', '\n')
    .match(/^version = "([^"]+)"$/m)?.[1];
  const locked = read('app/server/uv.lock')
    .replaceAll('\r\n', '\n')
    .split('[[package]]')
    .find((part) => /^name = "mp-crm-server"$/m.test(part))
    ?.match(/^version = "([^"]+)"$/m)?.[1];
  requireState(
    JSON.parse(read('app/package.json')).version === version &&
      python === expectedPython &&
      locked === expectedPython,
    'Publication version differs between manifests or uv.lock',
  );
  return version;
}

export function verifyTag(output, tag, head) {
  const refs = new Map(
    output
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => line.trim().split(/\s+/).reverse()),
  );
  const direct = refs.get(`refs/tags/${tag}`);
  const peeled = refs.get(`refs/tags/${tag}^{}`);
  requireState(
    !direct || (peeled ?? direct) === head,
    `Existing ${tag} points to a different commit`,
  );
  return Boolean(direct);
}

export function verifiedRun(runs, head) {
  const run = runs
    .filter(
      (item) =>
        item.head_sha === head &&
        item.head_branch === 'main' &&
        item.event === 'workflow_dispatch',
    )
    .sort((a, b) => b.id - a.id)[0];
  requireState(
    run?.status === 'completed' &&
      run.conclusion === 'success' &&
      Number.isSafeInteger(run.run_attempt) &&
      run.run_attempt > 0,
    'Latest manually dispatched main CI for this exact commit is not successful; retry publication after CI completes',
  );
  return run;
}

export function changelogNotes(source, version) {
  const sections = source.replaceAll('\r\n', '\n').split(/^## /m).slice(1);
  const matches = sections.filter((section) => {
    const heading = section.split('\n')[0];
    const escaped = version.replaceAll('.', '\\.');
    return new RegExp(
      `^(?:${escaped}|\\[${escaped}\\])(?: - \\d{4}-\\d{2}-\\d{2})?$`,
    ).test(heading);
  });
  requireState(
    matches.length === 1,
    'Expected one exact release section in CHANGELOG.md',
  );
  const body = matches[0].slice(matches[0].indexOf('\n') + 1).trim();
  requireState(
    /^- .+/m.test(body),
    'CHANGELOG.md release section must describe changes',
  );
  return { title: `MP CRM ${version}`, body: `${body}\n` };
}

export function verifyRelease(
  release,
  tag,
  notes,
  title,
  { allowDraft = false } = {},
) {
  const prerelease = releaseChannel(tag.slice(1)) !== 'latest';
  requireState(
    release.tag_name === tag &&
      (allowDraft || !release.draft) &&
      release.prerelease === prerelease,
    'Release classification differs from the expected published version',
  );
  requireState(
    release.body?.replaceAll('\r\n', '\n').trim() ===
      notes.replaceAll('\r\n', '\n').trim(),
    'Published release notes differ from the prepared notes',
  );
  requireState(
    release.name === title,
    'Published release title differs from the prepared title',
  );
}

export function imageDigest(run, image) {
  const manifest = JSON.parse(
    run('docker', [
      'buildx',
      'imagetools',
      'inspect',
      image,
      '--format',
      '{{json .Manifest}}',
    ]),
  );
  requireState(
    /^sha256:[0-9a-f]{64}$/.test(manifest.digest),
    'Registry returned an invalid image digest',
  );
  return manifest.digest;
}

export function promoteTag(run, image, digest, tag) {
  run('docker', [
    'buildx',
    'imagetools',
    'create',
    '--prefer-index=false',
    '--tag',
    `${image}:${tag}`,
    `${image}@${digest}`,
  ]);
  requireState(
    imageDigest(run, `${image}:${tag}`) === digest,
    `Image ${tag} digest differs from the verified main image`,
  );
}

export function verifiedArtifact(run, repo, ci, head, version) {
  const temporary = mkdtempSync(join(tmpdir(), 'mp-crm-release-artifact-'));
  try {
    run('gh', [
      'run',
      'download',
      String(ci.id),
      '--repo',
      repo,
      '--name',
      `release-artifact-${head}-${ci.run_attempt}`,
      '--dir',
      temporary,
    ]);
    const metadata = readFileSync(join(temporary, 'release-artifact.json'));
    const evidence = JSON.parse(metadata);
    const image = `ghcr.io/${repo.toLowerCase()}`;
    requireState(
      evidence.commit === head &&
        evidence.version === version &&
        /^sha256:[a-f0-9]{64}$/.test(evidence.digest ?? '') &&
        evidence.candidate === `${image}@${evidence.digest}`,
      'CI production artifact evidence differs from the exact publication commit',
    );
    const name = deploymentName(version);
    requireState(
      evidence.deployment?.name === name,
      'Missing verified deployment archive',
    );
    const archive = readFileSync(join(temporary, name));
    const checksum = readFileSync(join(temporary, `${name}.sha256`));
    requireState(
      sha256(archive) === evidence.deployment.checksum &&
        checksum.toString('utf8') ===
          `${evidence.deployment.checksum.slice(7)}  ${name}\n`,
      'Deployment archive checksum differs from CI evidence',
    );
    return {
      digest: evidence.digest,
      reference: evidence.candidate,
      assets: new Map([
        ['release-artifact.json', metadata],
        [name, archive],
        [`${name}.sha256`, checksum],
      ]),
    };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function missingAssets(release, assets) {
  return [...assets].filter(([name, content]) => {
    const recorded = release.assets?.find((asset) => asset.name === name);
    if (!recorded && release.draft) return true;
    requireState(
      recorded?.digest === sha256(content),
      `Release asset ${name} is missing or differs from CI evidence`,
    );
    return false;
  });
}

function readRelease(api, id, ready) {
  requireState(
    Number.isSafeInteger(id) && id > 0,
    'GitHub returned an invalid release ID',
  );
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt)
      Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        250 * 2 ** (attempt - 1),
      );
    let release;
    try {
      release = api(`releases/${id}`);
    } catch (error) {
      if (!/HTTP 404/.test(error.stderr ?? '') || attempt === 3) throw error;
      continue;
    }
    requireState(release?.id === id, 'GitHub returned a different release ID');
    if (ready(release)) return release;
  }
  throw new Error(
    'GitHub release state is not ready; resume publication with the same validation run',
  );
}

function publishGitHubRelease({
  gh,
  api,
  repo,
  head,
  tag,
  notes,
  title,
  channel,
  existing,
  assets,
}) {
  const temporary = mkdtempSync(join(tmpdir(), 'mp-crm-release-notes-'));
  try {
    const request = (method, path, body) => {
      const file = join(temporary, 'request.json');
      writeFileSync(file, JSON.stringify(body), 'utf8');
      return api(
        path,
        '--method',
        method,
        '--header',
        'Content-Type: application/json',
        '--input',
        file,
      );
    };
    // Use the creation response and its ID; release discovery can lag writes.
    const draft =
      existing ??
      request('POST', 'releases', {
        tag_name: tag,
        target_commitish: head,
        name: title,
        body: notes,
        draft: true,
        prerelease: channel !== 'latest',
      });
    requireState(draft?.draft === true, 'Expected a resumable draft release');
    requireState(
      Number.isSafeInteger(draft.id) && draft.id > 0,
      'GitHub returned an invalid release ID',
    );
    verifyRelease(draft, tag, notes, title, { allowDraft: true });
    for (const [name, content] of missingAssets(draft, assets)) {
      const file = join(temporary, name);
      writeFileSync(file, content);
      gh(
        'api',
        '--method',
        'POST',
        '--header',
        'Content-Type: application/octet-stream',
        '--header',
        `Content-Length: ${content.length}`,
        '--input',
        file,
        `https://uploads.github.com/repos/${repo}/releases/${draft.id}/assets?name=${encodeURIComponent(name)}`,
      );
    }
    const completeDraft = readRelease(api, draft.id, (release) => {
      verifyRelease(release, tag, notes, title, { allowDraft: true });
      return release.draft === true && !missingAssets(release, assets).length;
    });
    request('PATCH', `releases/${completeDraft.id}`, {
      tag_name: tag,
      draft: false,
      make_latest: channel === 'latest' ? 'true' : 'false',
    });
    return readRelease(api, draft.id, (release) => {
      verifyRelease(release, tag, notes, title, { allowDraft: true });
      return release.draft === false && !missingAssets(release, assets).length;
    });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export function publish({ run, read, validationRun }) {
  const git = (...args) => run('git', args).trim();
  const gh = (...args) => run('gh', args).trim();
  requireState(
    git('branch', '--show-current') === 'main',
    'Publish only from main',
  );
  requireState(
    !git('status', '--porcelain'),
    'Publication requires a clean working tree',
  );
  const head = git('rev-parse', 'HEAD');
  const origin = git('remote', 'get-url', 'origin');
  const repo = origin.match(
    /^(?:https:\/\/github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?$/,
  )?.[1];
  requireState(repo, 'Origin must be a GitHub repository');
  const api = (path, ...args) =>
    JSON.parse(gh('api', ...args, `repos/${repo}/${path}`));
  const assertHead = () =>
    requireState(
      api('git/ref/heads/main').object.sha === head,
      'Local HEAD differs from remote main',
    );
  assertHead();
  const version = publicationVersion(read);
  const tag = `v${version}`;
  const channel = releaseChannel(version);
  git('ls-files', '--error-unmatch', '--', 'CHANGELOG.md');
  const { title, body: notes } = changelogNotes(read('CHANGELOG.md'), version);
  const runs = api(
    `actions/workflows/ci.yml/runs?head_sha=${head}&branch=main&per_page=100`,
  ).workflow_runs;
  let ci;
  if (validationRun) {
    const selection = /^(\d+):(\d+)$/.exec(validationRun);
    requireState(selection, 'Validation evidence must use RUN_ID:ATTEMPT');
    const [, id, attempt] = selection;
    requireState(
      runs.some((run) => String(run.id) === id),
      'Selected run is not part of this release workflow',
    );
    ci = verifiedRun([api(`actions/runs/${id}/attempts/${attempt}`)], head);
    requireState(
      String(ci.id) === id && String(ci.run_attempt) === attempt,
      'Validation attempt did not match the selected evidence',
    );
  } else {
    ci = verifiedRun(runs, head);
  }
  const jobs = api(
    `actions/runs/${ci.id}/attempts/${ci.run_attempt}/jobs?per_page=100`,
  ).jobs;
  requireState(
    jobs.some((job) => job.name === 'image' && job.conclusion === 'success'),
    'Main CI has not verified the immutable image',
  );
  const artifact = verifiedArtifact(run, repo, ci, head, version);
  const remoteTags = () =>
    git(
      'ls-remote',
      '--tags',
      'origin',
      `refs/tags/${tag}`,
      `refs/tags/${tag}^{}`,
    );
  const exists = verifyTag(remoteTags(), tag, head);
  if (git('tag', '--list', tag))
    requireState(
      git('rev-parse', `${tag}^{commit}`) === head,
      `Local ${tag} points to a different commit`,
    );
  const list = () =>
    JSON.parse(
      gh('api', '--paginate', '--slurp', `repos/${repo}/releases?per_page=100`),
    ).flat();
  const allReleases = list();
  const published = allReleases.find((release) => release.tag_name === tag);
  if (published) {
    requireState(exists, 'Published release has no matching remote tag');
    verifyRelease(published, tag, notes, title, { allowDraft: true });
    missingAssets(published, artifact.assets);
  }
  if (channel)
    requireState(
      !allReleases.some(
        (release) =>
          !release.draft &&
          typeof release.tag_name === 'string' &&
          (channel === 'beta'
            ? /^v0\.\d+\.\d+$/
            : /^v[1-9]\d*\.\d+\.\d+$/
          ).test(release.tag_name) &&
          compareVersions(release.tag_name.slice(1), version) > 0,
      ),
      'A newer version already owns this release channel',
    );
  const image = `ghcr.io/${repo.toLowerCase()}`;
  const digest = imageDigest(run, artifact.reference);
  requireState(
    digest === artifact.digest,
    'Registry image digest differs from the tested CI production candidate',
  );
  const versionTag = `${image}:${version}`;
  let versionDigest;
  try {
    versionDigest = imageDigest(run, versionTag);
  } catch (error) {
    if (!/manifest unknown|not found/i.test(error.stderr ?? '')) throw error;
  }
  requireState(
    !versionDigest || versionDigest === digest,
    'Version image already points to a different digest',
  );
  assertHead();
  if (!versionDigest) promoteTag(run, image, digest, version);
  if (!exists) {
    // The explicit SHA avoids creating or moving a local tag and permits safe retries.
    git('push', 'origin', `${head}:refs/tags/${tag}`);
  }
  verifyTag(remoteTags(), tag, head);
  const release =
    !published || published.draft
      ? publishGitHubRelease({
          gh,
          api,
          repo,
          head,
          tag,
          notes,
          title,
          channel,
          existing: published,
          assets: artifact.assets,
        })
      : readRelease(api, published.id, () => true);
  verifyRelease(release, tag, notes, title);
  missingAssets(release, artifact.assets);
  if (channel === 'latest')
    requireState(
      api('releases/latest').tag_name === tag,
      'Published version is not Latest',
    );
  if (channel) promoteTag(run, image, digest, channel);
  requireState(
    verifyTag(remoteTags(), tag, head),
    'Remote release tag disappeared',
  );
  return release.html_url;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [option, validationRun, ...extra] = process.argv.slice(2);
  requireState(
    option === undefined ||
      (option === '--validation-run' && validationRun && !extra.length),
    'Usage: pnpm release:publish [--validation-run RUN_ID:ATTEMPT]',
  );
  const read = (file) =>
    new TextDecoder('utf-8', { fatal: true }).decode(
      readFileSync(resolve(root, file)),
    );
  const run = (command, args) =>
    execFileSync(command, args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  try {
    console.info(publish({ run, read, validationRun }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
