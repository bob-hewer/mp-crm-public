import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deploymentName, sha256 } from './deployment-artifact.mjs';
import {
  publishedReleaseRecords,
  resolvePublishedRelease,
} from './previous-release.mjs';
import { compareVersions, releaseChannel } from './version.mjs';
import { verifyComposeTransition } from './upgrade-compose.mjs';

export const deploymentProtocolFloor = '0.1.0-alpha.3';
export const catalogPath = 'deploy/go-production/catalog.json';
const catalogFile = new URL(`../../${catalogPath}`, import.meta.url);
const packageFile = new URL('../../package.json', import.meta.url);

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function transitionGraph(candidateVersion, catalog) {
  const { format, rollback_floor: floor, transitions } = catalog ?? {};
  if (
    format !== 1 ||
    !Array.isArray(transitions) ||
    compareVersions(floor, deploymentProtocolFloor) < 0 ||
    (compareVersions(floor, candidateVersion) > 0 &&
      (floor !== deploymentProtocolFloor || transitions.length > 0))
  )
    throw new Error('Invalid deployment protocol or rollback floor');
  const versions = new Set([candidateVersion]);
  const forward = new Map();
  const reverse = new Map();
  let previous;
  for (const edge of [...transitions].sort((a, b) =>
    compareVersions(a?.from, b?.from),
  )) {
    const { from, to } = edge ?? {};
    if (
      !object(edge?.forward) ||
      (edge?.reverse !== null && !object(edge?.reverse)) ||
      compareVersions(from, deploymentProtocolFloor) < 0 ||
      compareVersions(from, to) >= 0 ||
      compareVersions(to, candidateVersion) > 0
    )
      throw new Error('Invalid transition in release catalog');
    const successors = forward.get(from) ?? new Set();
    if (successors.has(to))
      throw new Error('Duplicate transition in release catalog');
    if (previous && previous.to !== from)
      throw new Error(
        'Deployment catalog must describe one linear release chain',
      );
    previous = edge;
    successors.add(to);
    forward.set(from, successors);
    if (edge.reverse !== null && compareVersions(from, floor) >= 0) {
      const predecessors = reverse.get(to) ?? new Set();
      predecessors.add(from);
      reverse.set(to, predecessors);
    }
    versions.add(from);
    versions.add(to);
  }
  if (
    compareVersions(candidateVersion, floor) > 0 &&
    !reaches(forward, floor, candidateVersion)
  )
    throw new Error(
      `The deployment catalog must reach ${candidateVersion} from ${floor}`,
    );
  return {
    floor,
    versions: [...versions].sort(compareVersions),
    forward,
    reverse,
  };
}

function reaches(graph, source, target) {
  const reachable = new Set([source]);
  for (const version of reachable) {
    if (version === target) return true;
    for (const next of graph.get(version) ?? []) reachable.add(next);
  }
  return false;
}

export function upgradeQualification(candidateVersion, catalog) {
  const { versions, forward, reverse } = transitionGraph(
    candidateVersion,
    catalog,
  );
  const cases = [];
  for (const release of versions) {
    const earlier = versions.filter(
      (version) => compareVersions(version, release) < 0,
    );
    const upgrades = earlier.filter((source) =>
      reaches(forward, source, release),
    );
    const covered = new Set();
    for (const rollback of earlier) {
      if (!reaches(reverse, release, rollback)) continue;
      // Prefer an earlier source so the rollback target's image has never run.
      const source = upgrades.find(
        (start) => compareVersions(start, rollback) <= 0,
      );
      if (!source)
        throw new Error(`No qualified source for ${release} → ${rollback}`);
      cases.push({ source, forward: release, rollback });
      covered.add(source);
    }
    for (const source of upgrades)
      if (!covered.has(source))
        cases.push({ source, forward: release, rollback: null });
  }
  return cases;
}

export function releaseCatalog() {
  return JSON.parse(readFileSync(catalogFile, 'utf8'));
}

// Skipped releases still need their own source archive, writes and interruption.
// A forward-only route can require recovery even with an unchanged schema.
export function composeTransitions(version, catalog) {
  const cases = upgradeQualification(version, catalog);
  if (!cases.length && compareVersions(version, deploymentProtocolFloor) <= 0)
    return [];
  const releases = [
    deploymentProtocolFloor,
    '0.1.0-alpha.4',
    '0.1.0-alpha.5',
    '0.1.0-alpha.6',
    '0.1.0-alpha.7',
    '0.1.0-beta.1',
    '0.1.0-beta.2',
  ];
  const [edge, ...upgrades] = catalog.transitions;
  if (
    catalog.rollback_floor !== deploymentProtocolFloor ||
    catalog.transitions.length !== releases.indexOf(version) ||
    catalog.transitions.some(
      ({ from, to, reverse }, index) =>
        from !== releases[index] ||
        to !== releases[index + 1] ||
        (index === 0 ? !reverse : reverse !== null),
    )
  )
    throw new Error('Unsupported Compose transition matrix');
  for (const step of [edge.forward, edge.reverse])
    assert.deepEqual(
      step.migrations,
      [],
      'A tag-only change cannot run migrations',
    );
  const migrations = new Map([
    ['0.1.0-alpha.5', ['alpha5-access-and-records']],
    ['0.1.0-beta.1', ['beta1-postgres-catalog-and-task-reminders']],
  ]);
  for (const upgrade of upgrades)
    assert.deepEqual(
      upgrade.forward,
      {
        migrations: migrations.get(upgrade.to) ?? [],
        backupRequired: true,
        recovery: 'restore-backup-and-file-stores',
      },
      'Unexpected forward migration or recovery plan',
    );
  return cases;
}

export function releaseCompatibility(candidateVersion, catalogBytes) {
  const catalog = JSON.parse(catalogBytes);
  const { floor } = transitionGraph(candidateVersion, catalog);
  return {
    format: catalog.format,
    rollbackFloor: floor,
    catalogDigest: sha256(catalogBytes),
    transitions: catalog.transitions.map(({ from, to, forward, reverse }) => ({
      from,
      to,
      ...((forward.migrations?.length || forward.backupRequired) && {
        forward,
      }),
      rollback: reverse !== null && compareVersions(from, floor) >= 0,
    })),
  };
}

export function transitionInputs(run, candidate, candidateVersion, cases) {
  const versions = new Set(
    cases.flatMap(({ source, forward, rollback }) =>
      [source, forward, rollback].filter(
        (version) => version && version !== candidateVersion,
      ),
    ),
  );
  const images = new Map([
    [candidateVersion, { image: candidate, version: candidateVersion }],
  ]);
  const archives = new Map();
  if (!versions.size) return { images, archives };
  const origin = run('git', ['remote', 'get-url', 'origin']).trim();
  const repository = origin.match(
    /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?$/,
  )?.[1];
  const published = publishedReleaseRecords(run, repository);
  for (const version of versions) {
    const channel = releaseChannel(version);
    const releases = published.filter(
      (release) =>
        !release.draft &&
        release.published_at &&
        release.tag_name === `v${version}` &&
        release.prerelease === (channel !== 'latest'),
    );
    if (releases.length !== 1)
      throw new Error(
        `Deployment catalog requires a published image for ${version}`,
      );
    images.set(version, {
      ...resolvePublishedRelease(run, repository, releases[0]),
      version,
    });
    archives.set(version, {
      base: `https://github.com/${repository}/releases/download/v${version}/`,
      assets: releases[0].assets,
    });
  }
  return { images, archives };
}

// Trust the digests from the authenticated listing. Fetch only public asset
// URLs and never send credentials to a release download redirect.
function sourceArchive(run, cache, version, { base, assets }) {
  const name = deploymentName(version);
  const directory = join(cache, version);
  const cached = existsSync(directory);
  if (!cached) mkdirSync(directory);
  for (const file of [name, name + '.sha256', 'release-artifact.json']) {
    const matches = assets?.filter((asset) => asset.name === file);
    if (
      matches?.length !== 1 ||
      !/^sha256:[a-f0-9]{64}$/.test(matches[0].digest)
    )
      throw new Error(
        `Missing or ambiguous GitHub asset digest for ${version}/${file}`,
      );
    const target = join(directory, file);
    if (!cached)
      run('curl', [
        '--disable',
        '--fail',
        '--silent',
        '--show-error',
        '--location',
        '--proto',
        '=https',
        '--proto-redir',
        '=https',
        '--connect-timeout',
        '10',
        '--max-time',
        '120',
        '--max-filesize',
        String(16 << 20),
        '--retry',
        '2',
        '--output',
        target,
        base + file,
      ]);
    assert.equal(
      sha256(readFileSync(target)),
      matches[0].digest,
      `GitHub asset digest mismatch for ${version}/${file}`,
    );
  }
  return directory;
}

export async function runComposeTransitions(
  run,
  candidate,
  version,
  cases,
  verify = verifyComposeTransition,
) {
  const { images, archives } = transitionInputs(run, candidate, version, cases);
  const cache = mkdtempSync(join(tmpdir(), 'mp-crm-archives-'));
  try {
    const evidence = [];
    for (const route of cases) {
      const assets = sourceArchive(
        run,
        cache,
        route.source,
        archives.get(route.source),
      );
      const result = await verify(
        run,
        images.get(route.source),
        images.get(route.forward),
        route,
        assets,
      );
      evidence.push({ ...route, ...result });
    }
    return { images: [...images.values()], evidence };
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [candidate, reportDirectory, ...extra] = process.argv.slice(2);
  assert.ok(
    candidate && reportDirectory && !extra.length,
    'Usage: node scripts/ci/upgrade-drill.mjs <candidate-image> <report-directory>',
  );
  const run = (command, args) =>
    execFileSync(command, args, {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
  const version = JSON.parse(readFileSync(packageFile, 'utf8')).version;
  const bytes = readFileSync(catalogFile, 'utf8');
  const cases = composeTransitions(version, JSON.parse(bytes));
  const compatibility = releaseCompatibility(version, bytes);
  const embedded = run('docker', [
    'run',
    '--rm',
    '--network',
    'none',
    '--entrypoint',
    'cat',
    candidate,
    '/usr/share/mpcrm/catalog.json',
  ]);
  assert.equal(
    sha256(embedded),
    compatibility.catalogDigest,
    'Candidate embeds a different deployment catalog',
  );
  mkdirSync(reportDirectory, { recursive: true });
  const { images, evidence } = await runComposeTransitions(
    run,
    candidate,
    version,
    cases,
  );
  const result = {
    candidate,
    version,
    compatibility,
    images,
    cases,
    evidence,
    legacyConversion: null,
    configuredS3WithoutObjectChanges: null,
  };
  writeFileSync(
    resolve(reportDirectory, 'result.json'),
    JSON.stringify(result, null, 2) + '\n',
  );
  console.info(
    `Completed ${cases.length} Compose transition matrix scenarios.`,
  );
}
