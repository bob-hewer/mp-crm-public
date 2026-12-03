import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const pattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc)\.([1-9]\d*))?$/;
const stages = ['alpha', 'beta', 'rc'];

export function parseVersion(version) {
  const match = typeof version === 'string' && pattern.exec(version);
  if (!match) throw new Error('Invalid product version');
  const [, major, minor, patch, stage, number] = match;
  const components = [major, minor, patch].map(Number);
  const iteration = Number(number ?? 0);
  if (![...components, iteration].every(Number.isSafeInteger))
    throw new Error('Invalid product version');
  return { components, stage, iteration };
}

export function compareVersions(left, right) {
  const keys = (value) => {
    const { components, stage, iteration } = parseVersion(value);
    return [
      ...components,
      stage ? stages.indexOf(stage) : stages.length,
      iteration,
    ];
  };
  const b = keys(right);
  return (
    keys(left)
      .map((part, index) => Math.sign(part - b[index]))
      .find(Boolean) ?? 0
  );
}

export function pythonVersion(version) {
  const { components, stage, iteration } = parseVersion(version);
  const suffix = { alpha: 'a', beta: 'b', rc: 'rc' }[stage];
  return components.join('.') + (suffix ? suffix + iteration : '');
}

export function releaseChannel(version) {
  const { components, stage } = parseVersion(version);
  return stage ? null : components[0] === 0 ? 'beta' : 'latest';
}

export function nextVersion(current, kind) {
  const { components, stage } = parseVersion(current);
  if (stage) throw new Error('Expected a public release version');
  const index = ['major', 'minor', 'patch'].indexOf(kind);
  if (index < 0) throw new Error('Expected major, minor or patch');
  return components
    .map((part, position) =>
      position === index ? part + 1 : position > index ? 0 : part,
    )
    .join('.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const [mode, version, ...extra] = process.argv.slice(2);
  if (mode !== 'prepare' || !version || extra.length)
    throw new Error('Usage: pnpm release:prepare <version>');
  const python = pythonVersion(version);
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const branch = `release/${version}`;
  const currentBranch = git('branch', '--show-current');
  if (
    git('status', '--porcelain') ||
    (currentBranch !== 'main' &&
      (currentBranch !== branch ||
        git('rev-parse', 'HEAD') !== git('rev-parse', 'main')))
  )
    throw new Error('Prepare a release from a clean main branch');
  const files = ['package.json', 'app/package.json'];
  const original = new Map(
    [...files, 'app/server/pyproject.toml', 'app/server/uv.lock'].map(
      (file) => [file, readFileSync(root + file, 'utf8')],
    ),
  );
  const manifests = files.map((file) => JSON.parse(original.get(file)));
  if (
    compareVersions(version, manifests[0].version) <= 0 ||
    manifests[0].version !== manifests[1].version
  )
    throw new Error(
      'The new release version must be ahead of consistent manifests',
    );
  const projectFile = 'app/server/pyproject.toml';
  const project = original.get(projectFile);
  const oldPython = pythonVersion(manifests[0].version);
  if (project.match(/^version = "([^"]+)"\r?$/m)?.[1] !== oldPython)
    throw new Error('Python project version differs from the product version');
  if (currentBranch === 'main') git('switch', '--create', branch);
  try {
    writeFileSync(
      root + projectFile,
      project.replace(`version = "${oldPython}"`, `version = "${python}"`),
    );
    for (const [index, file] of files.entries()) {
      writeFileSync(
        root + file,
        JSON.stringify({ ...manifests[index], version }, null, 2) + '\n',
      );
    }
    execFileSync('uv', ['lock', '--project', 'app/server'], {
      cwd: root,
      stdio: 'inherit',
    });
  } catch (error) {
    for (const [file, content] of original) writeFileSync(root + file, content);
    throw error;
  }
  console.info(
    `Prepared release/${version}. Update CHANGELOG.md before opening the release pull request.`,
  );
}
