import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  root,
  run,
  nodeTests,
  collectChecks,
  verifyReport,
  browserFixtures,
  caddyContract,
  executeRuntime,
  withDatabase,
} from './check-environment.mjs';
import {
  changedPaths,
  inventory,
  planChecks,
  releaseContext,
} from './test-selection.mjs';
import { validatePreviousRelease } from './previous-release.mjs';
import { releaseCatalog, upgradeQualification } from './upgrade-drill.mjs';
import {
  partsFor,
  shardFiles,
  browserShardFiles,
  isBrowserPart,
  encodeBundle,
  decodeBundle,
  newReportDir,
  runLocalParts,
} from './check-parts.mjs';

const server = join(root, 'app/server');
const args = process.argv.slice(2);
const integration = [
  'MP_CRM_TEST_DATABASE_URL',
  'MP_CRM_TEST_REDIS_URL',
  'MP_CRM_TEST_POSTGRES_CONTAINER',
];
const requestFullIntegration = args.includes('--require-integration');
let uvPrefix = [];

const uv = (...argv) =>
  run('uv', [...uvPrefix, 'run', '--locked', ...argv], { cwd: server });
const client = (...argv) => run('pnpm', ['--dir', 'app', ...argv]);
const node = (...argv) => run(process.execPath, argv);
const docs = () => node('scripts/ci/check-docs.mjs');
const candidateVersion = () =>
  JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const serverFormat = () => uv('ruff', 'format', '--check', '.');
const clientFormat = () => client('format:check');
const repositoryFormat = () =>
  client(
    'exec',
    'prettier',
    '--check',
    '../scripts/ci/*.mjs',
    '../.github/workflows/*.yml',
    '../compose*.yaml',
    '../package.json',
  );
function serverStatic() {
  collectChecks((check) => {
    check('Ruff', () => uv('ruff', 'check', '.'));
    check('Pyright', () => uv('pyright'));
  });
}
function clientStatic() {
  collectChecks((check) => {
    for (const script of [
      'prepare:ui',
      'architecture:check',
      'localization:check',
      'typecheck',
      'lint',
    ])
      check(script, () => client(script));
  });
}

function ciStatic() {
  node('scripts/ci/validate-contracts.mjs');
  for (const dir of ['deploy', 'app/local', 'scripts/dev']) {
    if (!existsSync(join(root, dir))) continue;
    for (const entry of readdirSync(join(root, dir), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (entry.isFile() && entry.name.endsWith('.sh'))
        run('bash', ['-n', join(entry.parentPath, entry.name)]);
    }
  }
}
function serverTests(
  files,
  required,
  env = process.env,
  report,
  maxFailures = 0,
) {
  const workers = Number(process.env.MP_CRM_CI_PYTEST_WORKERS ?? 4);
  if (!Number.isInteger(workers) || workers < 1 || workers > 4)
    throw new Error('Expected 1 to 4 pytest workers per group');
  if (required) {
    const missing = integration.filter((name) => !env[name]?.trim());
    if (missing.length)
      throw new Error(
        `Required integration testing needs disposable services; missing: ${missing.join(', ')}`,
      );
  }
  if (files && !files.length) return;
  const markers = env.MP_CRM_TEST_DATABASE_URL?.trim()
    ? []
    : ['-m', 'not integration'];
  if (markers.length)
    console.info(
      'PostgreSQL integration tests excluded: MP_CRM_TEST_DATABASE_URL is unset.',
    );
  run(
    'uv',
    [
      ...uvPrefix,
      'run',
      '--locked',
      'pytest',
      ...markers,
      ...(required
        ? [
            '-n',
            String(Math.min(workers, availableParallelism())),
            '--dist',
            'load',
            '--maxschedchunk=2',
          ]
        : []),
      `--maxfail=${maxFailures}`,
      '-v',
      '--tb=short',
      '--durations=20',
      ...(report
        ? [
            `--junitxml=${report}`,
            '--basetemp=' + join(dirname(report), 'server-tmp'),
          ]
        : []),
      ...(files ?? []).map((path) => path.replace(/^app\/server\//, '')),
    ],
    { cwd: server, env, minutes: 120 },
  );
  if (report) verifyReport(report);
}
function clientTests(files, nodeFiles, directory) {
  collectChecks((check) => {
    if (!files || files.length)
      check('Vitest', () => {
        const report = directory && join(directory, 'vitest.xml');
        client(
          'test',
          ...(report
            ? [
                '--allowOnly=false',
                '--reporter=default',
                '--reporter=junit',
                '--outputFile.junit=' + report,
              ]
            : []),
          ...(files ?? []).map((path) => path.replace(/^app\//, '')),
        );
        if (report) verifyReport(report);
      });
    check('Client Node contracts', () =>
      nodeTests(nodeFiles, directory && join(directory, 'client-node.xml')),
    );
  });
}

function suite(name, files, temp) {
  collectChecks((check) => {
    if (name === 'docs') {
      check('Documentation', docs);
    } else if (name === 'ci') {
      check('CI static checks', ciStatic);
      check('CI Node contracts', () =>
        nodeTests(
          files?.node.filter((path) => path.startsWith('scripts/ci/')) ?? [
            'scripts/ci/*.test.mjs',
          ],
          temp && join(temp, 'ci-node.xml'),
        ),
      );
    } else if (name === 'server') {
      check('Server formatting', serverFormat);
      check('Server static checks', serverStatic);
      if (files?.pytest.length) {
        check('Pytest', () =>
          withDatabase((env) =>
            serverTests(files.pytest, true, env, join(temp, 'pytest.xml')),
          ),
        );
      } else if (!files) {
        check('Pytest', () => serverTests(undefined, requestFullIntegration));
      }
      check('Server build', () =>
        run('uv', [
          ...uvPrefix,
          'build',
          '--project',
          'app/server',
          ...(temp ? ['--out-dir', join(temp, 'dist')] : []),
        ]),
      );
    } else if (name === 'client') {
      check('Client formatting', clientFormat);
      check('Client static checks', clientStatic);
      check('Client tests', () =>
        clientTests(
          files?.vitest,
          files?.node.filter((path) => path.startsWith('app/client/')) ?? [
            'app/client/tests/server/*.test.mjs',
          ],
          temp,
        ),
      );
      check('Client build and icon budget', () => {
        client('build', '--manifest');
        client('exec', 'node', 'client/scripts/check-icon-budget.mjs');
      });
    } else throw new Error(`Unknown suite: ${name}`);
  });
}

function preparePython(sync = true) {
  const pinned = /^required-version = "==([\d.]+)"$/m.exec(
    readFileSync(join(server, 'pyproject.toml'), 'utf8'),
  )[1];
  const installed = run('uv', ['--version'], { output: 'pipe' }).split(' ')[1];
  if (installed !== pinned)
    uvPrefix = ['tool', 'run', '--from', `uv==${pinned}`, 'uv'];
  if (sync)
    run('uv', [...uvPrefix, 'sync', '--project', 'app/server', '--locked']);
}
async function preflight(
  target,
  base,
  expand,
  { releaseSource = false, previous, purpose, planOnly = false } = {},
) {
  if (!['local', 'main', 'develop', 'release'].includes(target))
    throw new Error('Expected local, main, develop or release');
  const release =
    target === 'release'
      ? (() => {
          const version = candidateVersion();
          const cases = upgradeQualification(version, releaseCatalog());
          return {
            ...releaseContext(version, previous?.tag ?? null),
            requireUpgrade: cases.length > 0,
            skipUpgrade: cases.length === 0,
          };
        })()
      : {};
  const plan = planChecks(changedPaths(root, base), {
    target,
    base,
    expand,
    ...release,
    ...(purpose && { purpose }),
    root,
  });
  console.info(JSON.stringify(plan, null, 2));
  if (target === 'main' || target === 'develop') {
    const git = (...argv) => run('git', argv, { output: 'pipe' });
    const source =
      process.env.GITHUB_HEAD_REF || git('branch', '--show-current');
    node(
      'scripts/ci/branch-policy.mjs',
      target,
      source,
      git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`),
      git('rev-parse', 'HEAD'),
    );
  }
  const bundle = {
    plan,
    releaseSource,
    previous: previous ?? null,
    browserShards: planOnly ? 4 : 1,
  };

  if (planOnly) {
    writeFileSync(
      process.env.GITHUB_OUTPUT,
      `parts=${JSON.stringify(partsFor(bundle))}\n` +
        `plan=${encodeBundle(bundle)}\n` +
        `operations=${JSON.stringify(plan.operations)}\n` +
        `live_specs=${JSON.stringify(plan.browser.lifecycle)}\n`,
      { flag: 'a' },
    );
    return;
  }

  const parts = partsFor(bundle);
  function prepare(needed, action) {
    if (!needed) return 'unused';
    try {
      action();
      return 'ok';
    } catch (error) {
      console.error('Dependency preparation failed', error);
      return 'failed';
    }
  }

  const prepared = {
    node: prepare(
      plan.suites.includes('ci') ||
        parts.includes('client') ||
        parts.some(isBrowserPart) ||
        (!releaseSource && plan.operations.includes('lifecycle')),
      () => client('install', '--frozen-lockfile'),
    ),
    python: prepare(
      parts.includes('server-checks') ||
        parts.some((part) => part.startsWith('pytest-')),
      preparePython,
    ),
  };

  await runLocalParts(bundle, prepared);
}

function executePart(bundle, part, directory) {
  const { plan } = bundle;
  const ops = plan.operations;

  if (!partsFor(bundle).includes(part))
    throw new Error(`Unexpected execution group: ${part}`);

  mkdirSync(directory, { recursive: true });

  try {
    collectChecks((check) => {
      const nodeReady = () =>
        check('Node dependencies', () => {
          const status = process.env.MP_CRM_CI_PREPARED_NODE;
          if (status === 'failed') throw new Error('Local Node setup failed');
          if (status !== 'ok') client('install', '--frozen-lockfile');
        });

      const pythonReady = () =>
        check('Python dependencies', () => {
          const status = process.env.MP_CRM_CI_PREPARED_PYTHON;
          if (status === 'failed') throw new Error('Local Python setup failed');
          preparePython(status !== 'ok');
        });

      if (part === 'contracts') {
        if (plan.suites.includes('docs')) check('Documentation', docs);
        if (plan.suites.includes('ci')) {
          check('CI contracts', () => suite('ci', plan.files, directory));
          if (nodeReady()) check('Repository formatting', repositoryFormat);
        }
        if (ops.includes('compose'))
          check('Compose and installer', () =>
            run('bash', ['deploy/tests/compose-contract.sh']),
          );
        if (ops.includes('caddy'))
          check('Caddy', () => caddyContract(directory));
      } else if (part === 'client') {
        if (nodeReady())
          check('Client', () => suite('client', plan.files, directory));
      } else if (isBrowserPart(part)) {
        if (nodeReady())
          check('Browser fixtures', () =>
            browserFixtures(
              browserShardFiles(bundle, part),
              join(directory, 'browser'),
            ),
          );
      } else if (part === 'server-checks') {
        if (!pythonReady()) return;
        if (plan.suites.includes('server'))
          check('Server checks and build', () =>
            suite('server', { ...plan.files, pytest: [] }, directory),
          );
        if (ops.includes('isolation'))
          check('Pytest isolation', () => {
            const report = join(directory, 'isolation.xml');
            uv(
              'pytest',
              '-q',
              '--junitxml=' + report,
              '--basetemp=' + join(directory, 'isolation-tmp'),
              'tests/test_pytest_isolation_script.py',
            );
            verifyReport(report);
          });
        if (ops.includes('recovery'))
          check('Database recovery', () =>
            uv('python', 'scripts/verify_database_recovery.py'),
          );
      } else if (part.startsWith('pytest-')) {
        if (pythonReady())
          check(part, () =>
            withDatabase((env) =>
              serverTests(
                shardFiles(plan, part),
                true,
                env,
                join(directory, 'pytest.xml'),
              ),
            ),
          );
      } else if (part === 'runtime') {
        let selected = ops.filter((op) =>
          ['lifecycle', 'restore', 'upgrade'].includes(op),
        );
        if (selected.includes('lifecycle') && !nodeReady())
          selected = selected.filter((op) => op !== 'lifecycle');
        if (!selected.length) return;

        const image = 'mp-crm:preflight-' + randomUUID();
        if (
          check('Production image', () =>
            run('docker', [
              'build',
              '--target',
              'production',
              '--build-arg',
              'MP_CRM_RELEASE_BUILD=1',
              '-t',
              image,
              '.',
            ]),
          )
        ) {
          try {
            check('Runtime operations', () =>
              executeRuntime(
                selected,
                image,
                directory,
                plan.browser.lifecycle,
              ),
            );
          } finally {
            check('Image cleanup', () => run('docker', ['image', 'rm', image]));
          }
        }
      }
    });
  } finally {
    // Preserve evidence, not temporary databases, binaries or build outputs.
    for (const name of ['server-tmp', 'isolation-tmp', 'dist', 'caddy'])
      rmSync(join(directory, name), { recursive: true, force: true });
  }
}

async function cli() {
  const p0 = args.includes('--critical')
    ? inventory(root).filter((entry) => entry.priority === 'P0')
    : null;
  switch (args[0]) {
    case 'setup':
      client('install', '--frozen-lockfile');
      preparePython();
      client('prepare:ui');
      break;
    case 'format':
      serverFormat();
      clientFormat();
      repositoryFormat();
      break;
    case 'static':
      serverStatic();
      clientStatic();
      suite('ci');
      break;
    case 'test':
      serverTests(
        p0?.filter((t) => t.runner === 'pytest').map((t) => t.path),
        requestFullIntegration,
      );
      clientTests(
        p0?.filter((t) => t.runner === 'vitest').map((t) => t.path),
        ['app/client/tests/server/*.test.mjs'],
      );
      nodeTests(['scripts/ci/*.test.mjs']);
      break;
    case 'suite':
      suite(args[1]);
      break;
    case 'affected':
      await preflight('local', args[1], args.includes('--expand'));
      break;
    case 'preflight': {
      const target = args[1] ?? 'main';
      if (
        args
          .slice(2)
          .some(
            (value) =>
              value.startsWith('--') &&
              !['--expand', '--plan-only'].includes(value),
          )
      )
        throw new Error('Unknown preflight option');
      const positional = args
        .slice(2)
        .filter((value) => !['--expand', '--plan-only'].includes(value));
      if (positional.length > 1)
        throw new Error('Expected at most one comparison revision');
      let previous;
      const releaseSource =
        target === 'release' && process.env.GITHUB_ACTIONS === 'true';
      if (target === 'release') {
        const output = run(
          process.execPath,
          ['scripts/ci/previous-release.mjs'],
          { output: 'pipe' },
        );
        previous = JSON.parse(output);
        if (previous !== null) validatePreviousRelease(previous);
        if (releaseSource)
          writeFileSync(
            process.env.GITHUB_OUTPUT,
            `previous=${JSON.stringify(previous)}\n`,
            { flag: 'a' },
          );
      }
      const base =
        target === 'release'
          ? previous?.commit
          : (positional[0] ?? `origin/${target === 'local' ? 'main' : target}`);
      await preflight(target, base, args.includes('--expand'), {
        planOnly: args.includes('--plan-only'),
        releaseSource,
        previous,
        purpose: target === 'release' && process.env.RELEASE_PURPOSE,
      });
      break;
    }
    case 'preflight-part': {
      const bundle = args[2]
        ? JSON.parse(readFileSync(args[2], 'utf8'))
        : decodeBundle(process.env.MP_CRM_CI_PLAN);
      const directory = resolve(
        process.env.MP_CRM_CI_REPORT_ROOT ?? newReportDir(),
      );
      executePart(bundle, args[1], directory);
      break;
    }
    case 'release-runtime': {
      const [image, sha] = args.slice(1);
      node('scripts/ci/release-artifact.mjs', 'verify', image, sha);
      const operations = JSON.parse(process.env.RELEASE_OPERATIONS);
      if (!operations.includes('lifecycle'))
        throw new Error(
          'Release requires exact artifact lifecycle verification',
        );
      const previous = JSON.parse(process.env.PREVIOUS_RELEASE);
      if (previous !== null) validatePreviousRelease(previous);
      if (
        upgradeQualification(candidateVersion(), releaseCatalog()).length &&
        !operations.includes('upgrade')
      )
        throw new Error(
          'The requested release omits its required Compose transition matrix',
        );
      client('install', '--frozen-lockfile');
      const temp = mkdtempSync(join(tmpdir(), 'mp-crm-release-'));
      try {
        executeRuntime(
          operations,
          image,
          temp,
          JSON.parse(process.env.RELEASE_LIVE_SPECS),
          resolve(
            process.env.MP_CRM_TRANSITION_REPORT_ROOT ??
              join(temp, 'transitions'),
          ),
        );
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
      break;
    }
    default:
      throw new Error(
        'Expected format, static, test, suite, affected, preflight or release-runtime',
      );
  }
}
await cli();
