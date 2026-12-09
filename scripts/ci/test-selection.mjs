import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyTest,
  consumers,
  dependencies,
  isTestCandidate,
  sourceArea,
} from './test-model.mjs';
import { publicationVersion } from './publish-release.mjs';
import { initialPublicAlpha } from './previous-release.mjs';
import { deploymentProtocolFloor } from './upgrade-drill.mjs';
import { compareVersions, parseVersion, pythonVersion } from './version.mjs';

export { classifyTest };
const repository = fileURLToPath(new URL('../../', import.meta.url));
const documentation =
  /^(?:docs\/.*\.md|README\.md|CONTRIBUTING\.md|CHANGELOG\.md|SECURITY\.md|AGENTS\.md)$/;
const targets = ['local', 'develop', 'main', 'release'];
const releaseTypes = ['patch', 'minor', 'major', 'prerelease'];
const purposes = ['targeted', 'integration', 'qualification'];

export function releaseContext(candidateVersion, previousTag) {
  const { components, stage } = parseVersion(candidateVersion);
  const firstPublic = previousTag === null;
  const alphaUpgrade = previousTag === initialPublicAlpha;
  let releaseType = 'major';
  if (!firstPublic) {
    if (typeof previousTag !== 'string' || !previousTag.startsWith('v'))
      throw new Error('Expected the previous public release tag or null');
    const previous = previousTag.slice(1);
    const parsed = parseVersion(previous);
    if (
      (parsed.stage && !alphaUpgrade) ||
      compareVersions(candidateVersion, previous) <= 0
    )
      throw new Error(
        'Expected an earlier public release as the comparison base',
      );
    if (!alphaUpgrade)
      releaseType = ['major', 'minor', 'patch'][
        components.findIndex((value, i) => value !== parsed.components[i])
      ];
  }
  if (stage) {
    const purpose = {
      alpha: 'targeted',
      beta: 'integration',
      rc: 'qualification',
    }[stage];
    return {
      releaseType: 'prerelease',
      purpose,
      firstPublic,
      ...(compareVersions(candidateVersion, deploymentProtocolFloor) <= 0
        ? { skipUpgrade: true }
        : alphaUpgrade && { requireUpgrade: true }),
    };
  }
  return { releaseType, firstPublic };
}

function git(root, ...args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
}

export function changedPaths(root, base) {
  if (!base) return undefined;
  try {
    const sha = git(
      root,
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${base}^{commit}`,
    ).trim();
    return [
      ...new Set(
        [
          ...git(
            root,
            'diff',
            '--name-only',
            '--no-renames',
            '-z',
            sha,
            '--',
          ).split('\0'),
          ...git(
            root,
            'ls-files',
            '--others',
            '--exclude-standard',
            '-z',
          ).split('\0'),
        ].filter(Boolean),
      ),
    ].sort();
  } catch (error) {
    console.error(
      `Cannot resolve affected files: ${error.message}. Using the full plan.`,
    );
    return undefined;
  }
}

export function inventory(root = repository) {
  // The working tree includes uncommitted tests during local preflight. Looking
  // outside established suite directories makes an unsupported new runner visible.
  const paths = git(
    root,
    'ls-files',
    '--cached',
    '--others',
    '--exclude-standard',
    '-z',
  )
    .split('\0')
    .filter(isTestCandidate);
  return paths
    .filter((path) => existsSync(join(root, path)))
    .sort()
    .map((path) => {
      const classification = classifyTest(
        path,
        readFileSync(join(root, path), 'utf8'),
      );
      if (!classification)
        throw new Error(`Unregistered test entry point: ${path}`);
      return { path, ...classification };
    });
}

const versionFiles = [
  'package.json',
  'app/package.json',
  'app/server/pyproject.toml',
  'app/server/uv.lock',
];

// Release preparation always updates these four files. A version bump must
// not hide changes to dependencies, package scripts or build configuration.
function onlyReleaseVersions(root, base, paths) {
  if (!base || !versionFiles.every((file) => paths?.includes(file)))
    return false;
  try {
    const sha = git(
      root,
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${base}^{commit}`,
    ).trim();
    const previous = Object.fromEntries(
      versionFiles.map((file) => [file, git(root, 'show', `${sha}:${file}`)]),
    );
    const current = Object.fromEntries(
      versionFiles.map((file) => [
        file,
        readFileSync(join(root, file), 'utf8'),
      ]),
    );
    const before = publicationVersion((file) => previous[file]);
    const after = publicationVersion((file) => current[file]);
    return (
      compareVersions(after, before) > 0 &&
      versionFiles.every((file) => {
        if (file.endsWith('.json')) {
          const manifest = JSON.parse(previous[file]);
          manifest.version = after;
          return (
            JSON.stringify(manifest) ===
            JSON.stringify(JSON.parse(current[file]))
          );
        }
        const prefix = 'name = "mp-crm-server"\nversion = "';
        return (
          previous[file].replace(
            prefix + pythonVersion(before) + '"',
            prefix + pythonVersion(after) + '"',
          ) === current[file]
        );
      })
    );
  } catch {
    // Includes incomplete history and any unrecognized manifest format.
    return false;
  }
}

function impact(paths, tests, versionChange) {
  if (!paths?.length) return { full: 'change range unavailable or empty' };
  const owners = new Set();
  const direct = new Set();
  const testsByPath = new Map(tests.map((test) => [test.path, test]));
  for (const path of paths) {
    if (documentation.test(path)) continue;
    const owner =
      versionChange && versionFiles.includes(path)
        ? 'version'
        : sourceArea(path);
    if (owner) {
      owners.add(owner);
      // API routes and worker handlers are exercised through process entry
      // points and injected ports in tests without an import of the route.
      if (['worker', 'api'].includes(owner)) owners.add('server');
      continue;
    }
    const test = testsByPath.get(path);
    if (!test || test.path.startsWith('scripts/ci/') || test.prerequisite)
      return { full: `shared or unmapped impact: ${path}` };
    direct.add(path);
    // Pytest modules provide shared harnesses imported by other modules.
    // Test helpers, fixture data and runner configuration fall back to full.
    if (test.runner === 'pytest') owners.add('server');
    if (test.runner === 'vitest') owners.add('client');
    if (test.runner === 'node' && !test.operation) owners.add('client');
    if (test.operation && test.runner !== 'playwright') {
      for (const area of test.areas) owners.add(area);
    }
  }
  return { owners, direct };
}

export function planChecks(paths, options = {}) {
  const {
    root = repository,
    target = 'local',
    expand = false,
    releaseType,
    purpose,
    firstPublic = false,
    requireUpgrade = false,
    skipUpgrade = false,
    tests = inventory(root),
  } = options;
  if (
    !targets.includes(target) ||
    (releaseType !== undefined && !releaseTypes.includes(releaseType)) ||
    (purpose !== undefined &&
      (!purposes.includes(purpose) || releaseType !== 'prerelease')) ||
    (target !== 'release' &&
      (releaseType || purpose || firstPublic || requireUpgrade || skipUpgrade))
  )
    throw new Error('Invalid test selection target or release context');
  const release = target === 'release';
  const scope = impact(
    paths,
    tests,
    release && onlyReleaseVersions(root, options.base, paths),
  );
  const full = expand
    ? 'explicit expansion'
    : scope.full ||
      (release &&
        (firstPublic ||
          releaseType === 'major' ||
          !releaseType ||
          (releaseType === 'prerelease' &&
            (!purpose || purpose === 'qualification'))) &&
        (firstPublic
          ? 'first public release'
          : 'complete release qualification'));
  const allCritical =
    release && (releaseType === 'minor' || purpose === 'integration');
  const areas = full
    ? new Set(Object.keys(dependencies))
    : consumers(scope.owners);
  const direct = scope.direct ?? new Set();
  if (release || areas.size || direct.size) areas.add('ci');
  const operations = new Set();
  const files = { pytest: [], vitest: [], node: [], playwright: [] };
  const browser = { 'browser-fixtures': [], lifecycle: [] };
  const excluded = [];
  const suites = new Set(['docs']);
  if (areas.has('ci')) suites.add('ci');
  if (areas.has('client')) suites.add('client');
  if (areas.has('server')) suites.add('server');
  const runtime =
    full ||
    release ||
    (target === 'main' && (areas.has('client') || direct.size > 0)) ||
    areas.has('deployment') ||
    tests.some(
      (test) => direct.has(test.path) && test.operation === 'lifecycle',
    );
  if (runtime) operations.add('lifecycle');
  for (const test of tests) {
    const { path, runner, priority, operation, prerequisite } = test;
    const affected =
      direct.has(path) || test.areas.some((area) => areas.has(area));
    let reason = prerequisite;
    if (
      operation === 'upgrade' &&
      (!release || (firstPublic && !requireUpgrade))
    )
      reason = firstPublic
        ? 'No preceding public release exists.'
        : 'Verified against a previous public release during release qualification.';
    if (operation === 'upgrade' && skipUpgrade)
      reason =
        'No earlier published version supports the Compose deployment protocol.';
    if (operation === 'release-install' && !release)
      reason = 'Requires the verified release archive.';
    if (operation === 'lifecycle' && !runtime)
      reason = 'Live stack is outside this change and target.';
    if (
      !reason &&
      !(
        full ||
        affected ||
        (allCritical && priority === 'P0') ||
        (operation === 'upgrade' && requireUpgrade) ||
        (operation === 'restore' && skipUpgrade) ||
        (operation === 'lifecycle' && runtime) ||
        (operation === 'release-install' && release)
      )
    )
      reason = 'Outside the affected areas and mandatory target baseline.';
    if (reason) {
      excluded.push({ path, reason });
      continue;
    }
    if (operation) operations.add(operation);
    if (runner === 'playwright') browser[operation].push(path);
    // The isolation driver supplies the evidence path required by its pytest
    // probe. Other native tests run directly or with their browser/edge driver.
    if (runner in files && operation !== 'isolation') files[runner].push(path);
    if (
      runner === 'pytest' ||
      operation === 'recovery' ||
      operation === 'isolation'
    )
      suites.add('server');
    if (
      runner === 'vitest' ||
      runner === 'playwright' ||
      path.startsWith('app/client/')
    )
      suites.add('client');
  }
  return {
    target,
    ...(release && { releaseType, purpose, firstPublic }),
    reason:
      full ||
      (areas.size
        ? 'affected areas and target baseline'
        : 'documentation only'),
    suites: ['docs', 'ci', 'server', 'client'].filter((suite) =>
      suites.has(suite),
    ),
    smoke: operations.has('lifecycle'),
    areas: [...areas].sort(),
    operations: [...operations].sort(),
    files,
    browser,
    excluded,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--inventory') {
    console.log(JSON.stringify(inventory(), null, 2));
  } else {
    const [target, ...argsRest] = args;
    let base;
    const options = { target };
    for (const arg of argsRest) {
      if (arg === '--expand') options.expand = true;
      else if (arg === '--first-public') options.firstPublic = true;
      else if (arg.startsWith('--release-type='))
        options.releaseType = arg.slice('--release-type='.length);
      else if (arg.startsWith('--purpose='))
        options.purpose = arg.slice('--purpose='.length);
      else if (base === undefined && !arg.startsWith('-')) base = arg;
      else throw new Error(`Unexpected selection argument: ${arg}`);
    }
    if (!targets.includes(target))
      throw new Error(
        'Expected --inventory or a local, main, develop or release target',
      );
    console.log(
      JSON.stringify(
        planChecks(changedPaths(repository, base), { ...options, base }),
      ),
    );
  }
}
