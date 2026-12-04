import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  root,
  run,
  nodeTests,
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
  uv('ruff', 'check', '.');
  uv('pyright');
}
function clientStatic() {
  for (const script of [
    'prepare:ui',
    'architecture:check',
    'localization:check',
    'typecheck',
    'lint',
  ])
    client(script);
}
function ciStatic() {
  node('scripts/ci/validate-contracts.mjs');
  for (const dir of ['deploy', 'app/local']) {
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
  maxFailures = 1,
) {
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
            String(Math.min(4, availableParallelism())),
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
  if (!files || files.length) {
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
  }
  nodeTests(nodeFiles, directory && join(directory, 'client-node.xml'));
}
function suite(name, files, temp, { maxFailures = 1 } = {}) {
  if (name === 'docs') return docs();
  if (name === 'ci') {
    ciStatic();
    nodeTests(
      files?.node.filter((path) => path.startsWith('scripts/ci/')) ?? [
        'scripts/ci/*.test.mjs',
      ],
      temp && join(temp, 'ci-node.xml'),
    );
  } else if (name === 'server') {
    serverFormat();
    serverStatic();
    if (files?.pytest.length) {
      withDatabase((env) =>
        serverTests(
          files.pytest,
          true,
          env,
          join(temp, 'pytest.xml'),
          maxFailures,
        ),
      );
    } else if (!files) serverTests(undefined, requestFullIntegration);
    run('uv', [
      ...uvPrefix,
      'build',
      '--project',
      'app/server',
      ...(temp ? ['--out-dir', join(temp, 'dist')] : []),
    ]);
  } else if (name === 'client') {
    clientFormat();
    clientStatic();
    clientTests(
      files?.vitest,
      files?.node.filter((path) => path.startsWith('app/client/')) ?? [
        'app/client/tests/server/*.test.mjs',
      ],
      temp,
    );
    client('build');
  } else throw new Error(`Unknown suite: ${name}`);
}
function preparePython() {
  const pinned = /^required-version = "==([\d.]+)"$/m.exec(
    readFileSync(join(server, 'pyproject.toml'), 'utf8'),
  )[1];
  const installed = run('uv', ['--version'], { output: 'pipe' }).split(' ')[1];
  if (installed !== pinned)
    uvPrefix = ['tool', 'run', '--from', `uv==${pinned}`, 'uv'];
  run('uv', [...uvPrefix, 'sync', '--project', 'app/server', '--locked']);
}
function preflight(
  target,
  base,
  expand,
  { releaseSource = false, previous, purpose } = {},
) {
  if (!['local', 'main', 'develop', 'release'].includes(target))
    throw new Error('Expected local, main, develop or release');
  const release =
    target === 'release'
      ? releaseContext(
          JSON.parse(readFileSync(join(root, 'package.json'))).version,
          previous?.tag ?? null,
        )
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
  const ops = plan.operations;
  const temp = mkdtempSync(join(tmpdir(), 'mp-crm-preflight-'));
  try {
    if (plan.suites.includes('docs')) docs();
    if (plan.suites.includes('ci')) suite('ci', plan.files, temp);
    if (
      plan.suites.includes('client') ||
      plan.suites.includes('ci') ||
      ops.includes('browser-fixtures') ||
      ops.includes('lifecycle')
    ) {
      client('install', '--frozen-lockfile');
      if (plan.suites.includes('ci')) repositoryFormat();
    }
    if (ops.includes('compose'))
      run('bash', ['deploy/tests/compose-contract.sh']);
    if (ops.includes('caddy')) caddyContract(temp);
    if (plan.suites.includes('client')) suite('client', plan.files, temp);
    if (ops.includes('browser-fixtures')) {
      browserFixtures(plan.browser['browser-fixtures']);
    }
    if (
      plan.suites.includes('server') ||
      ops.includes('recovery') ||
      ops.includes('isolation')
    )
      preparePython();
    if (plan.suites.includes('server')) {
      // An expanded local audit reports independent failures in the same run.
      suite('server', plan.files, temp, {
        maxFailures: target === 'local' && expand ? 0 : 1,
      });
    }
    if (ops.includes('isolation')) {
      const report = join(temp, 'isolation.xml');
      uv(
        'pytest',
        '-q',
        '--junitxml=' + report,
        '--basetemp=' + join(temp, 'isolation-tmp'),
        'tests/test_pytest_isolation_script.py',
      );
      verifyReport(report);
    }
    if (ops.includes('recovery'))
      uv('python', 'scripts/verify_database_recovery.py');
    if (releaseSource) {
      // The release job supplies the exact pushed digest to the same executor.
      writeFileSync(
        process.env.GITHUB_OUTPUT,
        `operations=${JSON.stringify(ops)}\nlive_specs=${JSON.stringify(plan.browser.lifecycle)}\n`,
        { flag: 'a' },
      );
    } else if (
      ops.some((op) => ['lifecycle', 'restore', 'upgrade'].includes(op))
    ) {
      const image = 'mp-crm:preflight-' + randomUUID();
      run('docker', [
        'build',
        '--target',
        'production',
        '--build-arg',
        'MP_CRM_RELEASE_BUILD=1',
        '-t',
        image,
        '.',
      ]);
      try {
        executeRuntime(ops, image, previous, temp, plan.browser.lifecycle);
      } finally {
        run('docker', ['image', 'rm', image]);
      }
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
function cli() {
  const p0 = args.includes('--critical')
    ? inventory(root).filter((entry) => entry.priority === 'P0')
    : null;
  switch (args[0]) {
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
      preflight('local', args[1], args.includes('--expand'));
      break;
    case 'preflight': {
      const target = args[1] ?? 'main';
      if (
        args
          .slice(2)
          .some((value) => value.startsWith('--') && value !== '--expand')
      )
        throw new Error('Unknown preflight option');
      const positional = args.slice(2).filter((value) => value !== '--expand');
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
      preflight(target, base, args.includes('--expand'), {
        releaseSource,
        previous,
        purpose: target === 'release' && process.env.RELEASE_PURPOSE,
      });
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
      client('install', '--frozen-lockfile');
      const temp = mkdtempSync(join(tmpdir(), 'mp-crm-release-'));
      try {
        executeRuntime(
          operations,
          image,
          previous,
          temp,
          JSON.parse(process.env.RELEASE_LIVE_SPECS),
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
cli();
