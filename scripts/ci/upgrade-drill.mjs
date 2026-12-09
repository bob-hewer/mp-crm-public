import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from './deployment-artifact.mjs';
import {
  publishedReleaseRecords,
  resolvePublishedRelease,
} from './previous-release.mjs';
import { compareVersions, releaseChannel } from './version.mjs';

export const deploymentProtocolFloor = '0.1.0-alpha.3';
export const catalogPath = 'app/server/src/mp_crm/data/deployment/catalog.json';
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

export function releaseCompatibility(candidateVersion, catalogBytes) {
  const catalog = JSON.parse(catalogBytes);
  const { floor } = transitionGraph(candidateVersion, catalog);
  return {
    format: catalog.format,
    rollbackFloor: floor,
    catalogDigest: sha256(catalogBytes),
    transitions: catalog.transitions.map(({ from, to, reverse }) => ({
      from,
      to,
      rollback: reverse !== null && compareVersions(from, floor) >= 0,
    })),
  };
}

export function transitionImages(run, candidate, candidateVersion, cases) {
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
  if (!versions.size) return images;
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
  }
  return images;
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
  const cases = upgradeQualification(version, JSON.parse(bytes));
  const compatibility = releaseCompatibility(version, bytes);
  const embedded = run('docker', [
    'run',
    '--rm',
    '--network',
    'none',
    '--entrypoint',
    'python',
    candidate,
    '-c',
    "from importlib.resources import files; import sys; sys.stdout.buffer.write(files('mp_crm').joinpath('data/deployment/catalog.json').read_bytes())",
  ]);
  assert.equal(
    sha256(embedded),
    compatibility.catalogDigest,
    'Candidate embeds a different deployment catalog',
  );
  const images = transitionImages(run, candidate, version, cases);
  mkdirSync(reportDirectory, { recursive: true });
  const prove = (
    route,
    { withoutObjectChanges = false, interrupt = false } = {},
  ) =>
    execFileSync(
      process.execPath,
      [
        fileURLToPath(new URL('./restore-drill.mjs', import.meta.url)),
        route[0].image,
        '--transition-route',
        JSON.stringify(route),
      ],
      {
        stdio: 'inherit',
        env: {
          ...process.env,
          MP_CRM_VERIFY_S3_CONFIGURATION: withoutObjectChanges ? '1' : '',
          MP_CRM_VERIFY_TRANSITION_INTERRUPTION: interrupt ? '1' : '',
        },
      },
    );
  prove([images.get(version)]);
  const legacyConversion = version === deploymentProtocolFloor;
  if (legacyConversion) {
    console.info(
      'Verifying the one-time conversion from the published alpha.2',
    );
    execFileSync(
      process.execPath,
      [
        fileURLToPath(
          new URL('./deployment-legacy-conversion.mjs', import.meta.url),
        ),
        candidate,
      ],
      { stdio: 'inherit' },
    );
  }
  const s3Case = cases.find(({ forward }) => forward === version);
  const s3Route = s3Case ? [s3Case.source, s3Case.forward] : null;
  if (s3Route) {
    // The catalog executor does not change object storage. The endpoint must
    // remain untouched even when a bucket is configured but unreachable.
    prove(
      s3Route.map((version) => images.get(version)),
      { withoutObjectChanges: true },
    );
  }
  const interruptionCase =
    cases.find(({ forward, rollback }) => forward === version && rollback) ??
    s3Case;
  for (const entry of cases) {
    const { source, forward, rollback } = entry;
    const route = [source, forward, ...(rollback ? [rollback] : [])].map(
      (version) => images.get(version),
    );
    console.info(
      `Verifying Compose transition ${route.map(({ version }) => version).join(' → ')}`,
    );
    prove(route, { interrupt: entry === interruptionCase });
  }
  const result = {
    candidate,
    version,
    compatibility,
    images: [...images.values()],
    cases,
    interruptedTransition: interruptionCase ?? null,
    legacyConversion: legacyConversion ? '0.1.0-alpha.2' : null,
    configuredS3WithoutObjectChanges: s3Route,
  };
  writeFileSync(
    resolve(reportDirectory, 'result.json'),
    JSON.stringify(result, null, 2) + '\n',
  );
  console.info(
    `Completed ${cases.length} Compose transition matrix scenarios.`,
  );
}
