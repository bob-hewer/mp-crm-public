import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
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

export function verifyReport(report) {
  // Native runners return success for explicit skips, including missing services.
  run('python3', [
    '-c',
    [
      'import sys, xml.etree.ElementTree as ET',
      'cases = ET.parse(sys.argv[1]).findall(".//testcase")',
      'skipped = [case.get("name") for case in cases if case.find("skipped") is not None]',
      'if not cases or skipped: sys.exit(f"Mandatory selection: {len(cases)} cases, skipped {skipped}")',
    ].join('\n'),
    report,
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
  if (report) verifyReport(report);
}
export function withDatabase(test) {
  const project = 'mp-crm-preflight-' + randomUUID();
  const compose = (...argv) =>
    run(
      'docker',
      [
        'compose',
        '--env-file',
        '/dev/null',
        '-p',
        project,
        '-f',
        'app/server/compose.test.yaml',
        '-f',
        'app/server/compose.preflight.yaml',
        ...argv,
      ],
      { output: 'pipe' },
    );
  try {
    compose('up', '-d', '--wait', '--wait-timeout', '90', 'postgres', 'redis');
    const endpoint = (service, port) => {
      const match = /^127\.0\.0\.1:(\d+)$/.exec(compose('port', service, port));
      if (!match)
        throw new Error(`Expected a private loopback port for ${service}`);
      return match[0];
    };
    test({
      ...process.env,
      MP_CRM_TEST_DATABASE_URL: `postgresql+psycopg://mp_crm_test:test_only@${endpoint('postgres', '5432')}/mp_crm_test`,
      MP_CRM_TEST_REDIS_URL: `redis://${endpoint('redis', '6379')}/0`,
      MP_CRM_TEST_POSTGRES_CONTAINER: compose('ps', '-q', 'postgres'),
    });
  } finally {
    compose('down', '--volumes', '--remove-orphans');
  }
}
export function caddyContract(directory) {
  const image = /^FROM (\S+) AS caddy$/im.exec(
    readFileSync(join(root, 'Dockerfile'), 'utf8'),
  )?.[1];
  if (!image) throw new Error('Production Caddy image not found');
  const binary = join(directory, 'caddy');
  const fd = openSync(binary, 'wx', 0o700);
  try {
    run(
      'docker',
      [
        'run',
        '--rm',
        '--network',
        'none',
        '--entrypoint',
        'cat',
        image,
        '/usr/bin/caddy',
      ],
      { output: fd },
    );
  } finally {
    closeSync(fd);
  }
  nodeTests(['deploy/tests/caddy.test.mjs'], join(directory, 'caddy.xml'), {
    ...process.env,
    CADDY_BINARY: binary,
  });
}

function browserImage() {
  const { version } = JSON.parse(
    readFileSync(
      join(root, 'app/node_modules/@playwright/test/package.json'),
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
      `${join(root, 'app')}:/workspace/app`,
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
    realpathSync(join(root, 'app/node_modules/@playwright/test/package.json')),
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
  previous,
  directory,
  liveSpecs,
) {
  collectChecks((check) => {
    if (operations.includes('lifecycle'))
      check('Lifecycle', () => lifecycle(image, liveSpecs));
    if (operations.includes('restore'))
      check('Restore', () =>
        run(process.execPath, ['scripts/ci/restore-drill.mjs', image]),
      );
    if (operations.includes('upgrade'))
      check('Upgrade', () => {
        if (!previous)
          throw new Error('Upgrade requires previous public release evidence');
        const evidence = join(directory, 'previous.json');
        writeFileSync(evidence, JSON.stringify(previous));
        run(process.execPath, [
          'scripts/ci/upgrade-drill.mjs',
          image,
          evidence,
        ]);
      });
  });
}
