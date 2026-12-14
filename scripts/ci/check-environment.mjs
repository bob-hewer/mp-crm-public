import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../../', import.meta.url));
export function run(command, argv, options = {}) {
  const {
    cwd = root,
    env = process.env,
    output = 'inherit',
    minutes = 20,
  } = options;
  // Do not log environment values or the (sometimes hundreds of) selected files.
  const label = [command, ...argv.slice(0, 5)].join(' ');
  console.info(`Running ${label}`);
  const started = performance.now();
  const result = spawnSync(command, argv, {
    cwd,
    env,
    timeout: minutes * 60_000,
    encoding: 'utf8',
    stdio: ['ignore', output, 'inherit'],
  });
  const elapsed = ((performance.now() - started) / 1000).toFixed(1);
  if (result.error || result.status !== 0)
    throw new Error(
      `${label} failed after ${elapsed}s (${result.error?.message ?? result.signal ?? result.status})`,
      { cause: result.error },
    );
  console.info(`Passed ${label} in ${elapsed}s`);
  return result.stdout?.trim();
}
export function collectChecks(execute) {
  const failures = [];
  execute((label, action) => {
    try {
      action();
      return true;
    } catch (error) {
      console.error(`FAILED: ${label}`, error);
      failures.push(error);
      return false;
    }
  });
  if (failures.length)
    throw new AggregateError(failures, `${failures.length} checks failed`);
}

export function verifyReport(report, runner, files) {
  // Native runners return success for explicit skips, including missing services.
  if (!['node', 'vitest'].includes(runner) || !files.length)
    throw new Error('Expected a nonempty Node or Vitest selection');
  run('python3', [
    '-I',
    'scripts/ci/check-report.py',
    report,
    runner,
    ...files,
  ]);
}
export function nodeTests(files, report, env = process.env) {
  if (!files.length) return;
  const reporters = report
    ? [
        '--test-reporter=spec',
        '--test-reporter-destination=stdout',
        '--test-reporter=junit',
        '--test-reporter-destination=' + report,
      ]
    : [];
  run(process.execPath, ['--test', ...reporters, ...files], { env });
  if (report) verifyReport(report, 'node', files);
}
function browserImage() {
  const { version } = JSON.parse(
    readFileSync(
      join(root, 'mp-frontend/node_modules/@playwright/test/package.json'),
      'utf8',
    ),
  );
  return `mcr.microsoft.com/playwright:v${version}-noble`;
}
export function browserFixtures(
  files,
  reports = join(root, '.runtime', 'browser-fixtures'),
) {
  // Both the fixture web server and its browsers live on the container's own
  // loopback interface. The checkout already contains the locked JS packages.
  mkdirSync(reports, { recursive: true });
  run(
    'docker',
    [
      'run',
      '--rm',
      '--init',
      '--network',
      'none',
      '--shm-size',
      '1g',
      '--user',
      `${process.getuid()}:${process.getgid()}`,
      '-e',
      'HOME=/tmp',
      '-v',
      `${join(root, 'mp-frontend')}:/workspace/mp-frontend`,
      '-v',
      `${join(root, 'mp-packages')}:/workspace/mp-packages:ro`,
      '-v',
      `${join(root, 'scripts')}:/workspace/scripts:ro`,
      '-v',
      `${join(root, 'package.json')}:/workspace/package.json:ro`,
      '-v',
      `${process.execPath}:/usr/local/bin/node:ro`,
      '-v',
      `${reports}:/reports`,
      '-e',
      'MP_CRM_BROWSER_REPORT_ROOT=/reports',
      '-w',
      '/workspace',
      browserImage(),
      'node',
      'scripts/ci/browser-fixtures.mjs',
      '--files',
      ...files,
    ],
    { minutes: 45 },
  );
}
function lifecycle(image, liveSpecs) {
  const name = 'mp-crm-browser-' + randomUUID();
  const path = '/' + randomUUID();
  // Resolve from Playwright's own package so this works with pnpm's strict tree.
  const cli = createRequire(
    realpathSync(
      join(root, 'mp-frontend/node_modules/@playwright/test/package.json'),
    ),
  );
  const playwright = createRequire(cli.resolve('playwright/package.json'));
  const directory = dirname(playwright.resolve('playwright-core/package.json'));
  run('docker', [
    'run',
    '--rm',
    '--detach',
    '--init',
    '--name',
    name,
    '--shm-size',
    '1g',
    '--user',
    `${process.getuid()}:${process.getgid()}`,
    '-e',
    'HOME=/tmp',
    '-p',
    '127.0.0.1::3218',
    '-v',
    `${directory}:/runner:ro`,
    browserImage(),
    'node',
    '/runner/cli.js',
    'run-server',
    '--host',
    '0.0.0.0',
    '--port',
    '3218',
    '--path',
    path,
  ]);
  try {
    const binding = run('docker', ['port', name, '3218/tcp'], {
      output: 'pipe',
    });
    if (!/^127\.0\.0\.1:\d+$/.test(binding))
      throw new Error('Expected private browser control port');
    run(
      process.execPath,
      ['scripts/ci/lifecycle.mjs', 'runtime', image, '--files', ...liveSpecs],
      {
        env: {
          ...process.env,
          PW_TEST_CONNECT_WS_ENDPOINT: `ws://${binding}${path}`,
          PW_TEST_CONNECT_EXPOSE_NETWORK: '<loopback>',
        },
      },
    );
  } finally {
    run('docker', ['stop', '-t', '5', name]);
  }
}
export function executeRuntime(
  operations,
  image,
  directory,
  liveSpecs,
  transitionReport,
) {
  collectChecks((check) => {
    if (operations.includes('lifecycle'))
      check('Lifecycle', () => lifecycle(image, liveSpecs));
    if (operations.includes('restore'))
      check('Install, pause, restart and restore', () =>
        run('bash', ['scripts/ci/test-go-production.sh', image], {
          minutes: 45,
        }),
      );
    if (operations.includes('upgrade') || transitionReport)
      check('Compose transitions', () =>
        run(
          process.execPath,
          [
            'scripts/ci/upgrade-drill.mjs',
            image,
            transitionReport ?? join(directory, 'transitions'),
          ],
          { minutes: 120 },
        ),
      );
  });
}
