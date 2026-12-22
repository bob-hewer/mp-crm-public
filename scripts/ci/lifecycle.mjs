import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserFileFilters, verifyBrowserReport } from './browser-results.mjs';
import { stageDeployment } from './deployment-files.mjs';
import { root, run } from './check-environment.mjs';

export function installation(directory, imageSettings) {
  const data = join(directory, 'data');
  assert.ok(!existsSync(data), 'Lifecycle tests require an empty installation');
  const project = 'mpcrm-ci-' + randomUUID();
  const probe = join(root, 'scripts/dev/go_install_probe.py');
  const port = execFileSync('python3', ['-I', probe, 'port'], {
    encoding: 'utf8',
  }).trim();
  const address = '127.0.0.1:' + port;
  const host = 'localhost:' + port;
  const origin = 'http://' + host;
  const settings = {
    ...imageSettings,
    COMPOSE_PROJECT_NAME: project,
    DB_NAME: 'mpcrm',
    DB_USER: 'mpcrm',
    DB_PASSWORD: randomUUID(),
    REDIS_PASSWORD: randomUUID(),
    MP_CRM_HOST: 'localhost',
    HTTP_PORT: port,
    HTTP_TRUSTED_ORIGIN: origin,
  };
  writeFileSync(
    join(directory, '.env'),
    Object.entries(settings)
      .map(([k, v]) => k + '=' + v + '\n')
      .join(''),
    { mode: 0o600, flag: 'wx' },
  );
  const env = {
    ...process.env,
    COMPOSE_FILE: join(directory, 'compose.yaml'),
  };
  for (const key of [
    ...Object.keys(settings),
    'MP_CRM_IMAGE_REPOSITORY',
    'MP_CRM_IMAGE_TAG',
    'COMPOSE_DISABLE_ENV_FILE',
    'COMPOSE_ENV_FILES',
    'COMPOSE_PROFILES',
    'DB_PORT',
    'REDIS_PORT',
  ])
    delete env[key];
  const options = {
    cwd: directory,
    env,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  };
  const exec = (...args) => execFileSync('docker', args, options).trim();
  const compose = (...args) => exec('compose', ...args);
  const cli = (...args) => compose('exec', '-T', 'server', 'mpcrm', ...args);
  const start = (...args) =>
    execFileSync(
      'bash',
      ['scripts/dev/test-up.sh', '--no-build', ...args],
      options,
    );
  const stop = (...args) =>
    execFileSync('bash', ['scripts/dev/test-down.sh', ...args], options);
  const verifyData = (stage) =>
    execFileSync(
      'python3',
      ['-I', probe, stage, address, directory, project, host],
      options,
    );
  assert.equal(
    exec('volume', 'ls', '-q', '--filter', 'name=^' + project + '_'),
    '',
  );
  assert.equal(
    exec(
      'ps',
      '-aq',
      '--filter',
      'label=com.docker.compose.project=' + project,
    ),
    '',
  );
  return {
    project,
    compose,
    exec,
    cli,
    verifyData,
    start,
    stop,
    cleanup(imageId) {
      stop('--volumes');
      // These private test directories belong to the database and daemon UIDs.
      // Return them to the test runner before it removes its temporary project.
      if (existsSync(data))
        exec(
          'run',
          '--rm',
          '--pull',
          'never',
          '--network',
          'none',
          '--read-only',
          '--user',
          '0:0',
          '--mount',
          'type=bind,source=' + data + ',target=/fixture',
          '--entrypoint',
          'chown',
          imageId,
          '-Rh',
          process.getuid() + ':' + process.getgid(),
          '/fixture',
        );
    },
    origin,
    address,
  };
}

export async function verifyInstallation(directory, image, liveSpecs) {
  // A release candidate is available by digest before the public tag exists.
  // Never overwrite an operator's tag while testing the tagged Compose file.
  const pinned = image.includes('@');
  const split = image.lastIndexOf(':');
  const repository = pinned
    ? 'mpcrm-verify-' + randomUUID()
    : image.slice(0, split);
  const tag = pinned
    ? JSON.parse(readFileSync(join(root, 'package.json'))).version
    : image.slice(split + 1);
  const selected = repository + ':' + tag;
  const {
    project,
    compose,
    exec,
    cli,
    verifyData,
    start,
    stop,
    cleanup,
    origin,
    address,
  } = installation(directory, {
    MP_CRM_IMAGE_REPOSITORY: repository,
    MP_CRM_IMAGE_TAG: tag,
  });
  const config = JSON.parse(compose('config', '--format', 'json'));
  assert.equal(config.name, project);
  for (const name of ['proxy', 'server', 'install', 'prepare'])
    assert.equal(config.services[name].image, selected);
  if (pinned && !exec('image', 'ls', '-q', image)) exec('pull', image);
  const imageId = exec('image', 'inspect', '--format', '{{.Id}}', image);
  const startAndCheck = (migrations) => {
    start('--wait', '--wait-timeout', '600');
    for (const service of ['server', 'install', 'proxy', 'prepare']) {
      const container = compose('ps', '-aq', service);
      assert.equal(exec('inspect', '-f', '{{.Image}}', container), imageId);
    }
    const id = compose('ps', '-aq', 'install');
    assert.equal(
      exec('inspect', '-f', '{{.State.Status}} {{.State.ExitCode}}', id),
      'exited 0',
    );
    const log = compose('logs', '--no-log-prefix', '--no-color', 'install');
    assert.equal(
      log.split(
        'Applying installation migrations through mpcrm migrate --start.',
      ).length - 1,
      migrations,
    );
    assert.equal(compose('port', 'proxy', '8080'), address);
    assert.equal(cli('migrate', 'status'), 'current');
  };
  if (pinned) exec('image', 'tag', image, selected);
  try {
    startAndCheck(1);
    const page = await fetch(origin + '/reset-password');
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<div id="root">/);
    const script = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
    assert.ok(script);
    const js = await fetch(origin + script);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);
    await js.body.cancel();
    assert.equal((await fetch(origin + '/assets/missing.js')).status, 404);
    const api = await fetch(origin + '/api/web/iam/auth');
    assert.deepEqual(await api.json(), { state: 'setup_required' });
    const revision = cli('metadata', 'status');
    cli(
      'metadata',
      'save',
      revision,
      '{"ContainerSave":{"fields":{"name":{"type":"short_text"}}}}',
    );
    verifyData('setup');
    stop();
    startAndCheck(0);
    verifyData('restart');
    if (liveSpecs) {
      const report = join(directory, 'browser-results.json');
      run(
        process.execPath,
        [
          'node_modules/@playwright/test/cli.js',
          'test',
          '--forbid-only',
          '--reporter=list,json',
          '--output=' + join(directory, 'results'),
          ...browserFileFilters(liveSpecs),
        ],
        {
          cwd: join(root, 'mp-frontend'),
          env: {
            ...process.env,
            PLAYWRIGHT_BASE_URL: origin,
            PLAYWRIGHT_JSON_OUTPUT_NAME: report,
            MPCRM_E2E_RECORD_MARKER: project,
            MPCRM_E2E_LOGIN: 'admin@admin.com',
            MPCRM_E2E_PASSWORD: 'admin-test-1234',
          },
        },
      );
      verifyBrowserReport(report, liveSpecs);
    }
    cli('maintenance', 'enter');
    start('install');
    assert.equal(exec('wait', compose('ps', '-aq', 'install')), '1');
    assert.match(
      cli('--output', 'ndjson', 'status'),
      /"applicationState":"maintenance"/,
    );
  } finally {
    try {
      cleanup(imageId);
    } finally {
      if (pinned) exec('image', 'rm', selected);
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, image, flag, ...liveSpecs] = process.argv.slice(2);
  assert.ok(
    mode === 'runtime' && image && flag === '--files' && liveSpecs.length,
  );
  const directory = mkdtempSync(join(tmpdir(), 'mpcrm-runtime-'));
  try {
    stageDeployment(
      (path) => readFileSync(join(root, path), 'utf8'),
      directory,
    );
    await verifyInstallation(directory, image, liveSpecs);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
