import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loopbackPort } from './loopback-port.mjs';

const [candidate] = process.argv.slice(2);
assert.ok(candidate && process.argv.length === 3);
const workspace = process.cwd();
const scratch = mkdtempSync(join(tmpdir(), 'mp-crm-legacy-conversion-'));
const previous = join(scratch, 'legacy');
const maintained = join(scratch, 'maintained');
mkdirSync(maintained);
const project = 'mp-crm-ci-legacy-' + randomUUID().slice(0, 8);
const origin = 'http://127.0.0.1:' + (await loopbackPort());
const port = new URL(origin).port;
const admin = 'owner@legacy-smoke.example.org';
const password = randomUUID() + randomUUID();
const dbName = 'legacy_crm_fixture';
const dbUser = 'fixture_owner';
const runtime = 'legacy_runtime';
const publisher = 'legacy_publisher';
const restore = 'legacy_publisher_restore';
const namespace = 'fixture_legacy';

function command(executable, args, cwd, quiet = false) {
  return execFileSync(executable, args, {
    cwd,
    encoding: 'utf8',
    stdio: quiet ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'inherit'],
  }).trim();
}

function compose(directory, ...args) {
  return command(
    'docker',
    ['compose', '--project-name', project, ...args],
    directory,
  );
}

function dotenv(directory, settings) {
  writeFileSync(
    join(directory, '.env'),
    Object.entries(settings)
      .map(([key, value]) => key + '=' + value)
      .join('\n') + '\n',
    { mode: 0o600 },
  );
}

async function login() {
  const response = await fetch(origin + '/api/auth/login', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: admin, password }),
    signal: AbortSignal.timeout(30_000),
  });
  assert.equal(response.status, 200);
  return (await response.json()).user.id;
}

try {
  const legacyImage = command(
    'python3',
    ['deploy/release.py', 'fetch', '0.1.0-alpha.2', previous],
    workspace,
  );
  const shared = {
    COMPOSE_PROJECT_NAME: project,
    COMPOSE_PROFILES: 'cache',
    WEB_HOST: '127.0.0.1',
    WEB_PORT: port,
    MP_CRM_ENV: 'development',
  };
  dotenv(previous, {
    ...shared,
    MP_CRM_IMAGE: legacyImage,
    MP_CRM_AUTH_WEB_ORIGIN: origin,
    POSTGRES_DB: dbName,
    POSTGRES_USER: dbUser,
    POSTGRES_PASSWORD: randomUUID(),
    MP_CRM_RUNTIME_DATABASE_USER: runtime,
    MP_CRM_RUNTIME_DATABASE_PASSWORD: randomUUID(),
    MP_CRM_PUBLISHER_DATABASE_USER: publisher,
    MP_CRM_PUBLISHER_DATABASE_PASSWORD: randomUUID(),
    MP_CRM_CACHE_REDIS_URL: 'redis://redis:6379/0',
    MP_CRM_CACHE_NAMESPACE: namespace,
    BOOTSTRAP_ADMIN_EMAIL: admin,
    BOOTSTRAP_ADMIN_DISPLAY_NAME: 'Legacy fixture administrator',
    BOOTSTRAP_ADMIN_PASSWORD: password,
  });
  copyFileSync(
    join(workspace, 'compose.yaml'),
    join(maintained, 'compose.yaml'),
  );
  dotenv(maintained, {
    ...shared,
    MP_CRM_IMAGE: candidate.split(/[ @]/)[0].replace(/:[^/:]+$/, ''),
    MP_CRM_IMAGE_TAG: '0.1.0-alpha.3',
    MP_CRM_IMAGE_REF: candidate,
    MP_CRM_URL: origin,
  });

  compose(previous, 'pull');
  compose(previous, 'up', '-d', '--wait', '--wait-timeout', '240');
  const running = new Set(
    compose(previous, 'ps', '--services', '--filter', 'status=running').split(
      '\n',
    ),
  );
  for (const service of [
    'db',
    'redis',
    'app',
    'worker',
    'publisher',
    'restore',
    'web',
  ]) {
    assert.ok(running.has(service), 'Legacy running service: ' + service);
  }
  const original = await login();
  compose(
    previous,
    'exec',
    '-T',
    'app',
    'python',
    '-c',
    "from pathlib import Path; Path('/data/files/legacy-adoption-proof').write_text('preserved')",
  );
  compose(
    previous,
    'exec',
    '-T',
    'redis',
    'redis-cli',
    'SET',
    'mp-crm:' + namespace + ':publication-fence',
    '1',
  );

  command(
    'python3',
    ['deploy/legacy-convert.py', previous, maintained],
    workspace,
  );
  command(
    'python3',
    ['deploy/legacy-convert.py', previous, maintained],
    workspace,
  );
  const services = compose(maintained, 'ps', '-a', '--services').split('\n');
  assert.ok(!services.includes('publisher') && !services.includes('restore'));
  assert.equal(await login(), original);
  assert.equal(
    compose(
      maintained,
      'exec',
      '-T',
      'app',
      'cat',
      '/data/files/legacy-adoption-proof',
    ),
    'preserved',
  );
  const checks = compose(
    maintained,
    'exec',
    '-T',
    'db',
    'psql',
    '-X',
    '-qAt',
    '-U',
    dbUser,
    '-d',
    dbName,
    '-c',
    'SELECT version FROM mp_deployment_state WHERE singleton; ' +
      "SELECT EXISTS(SELECT FROM pg_roles WHERE rolname IN ('" +
      runtime +
      "','" +
      publisher +
      "','" +
      restore +
      "'));",
  );
  assert.deepEqual(checks.split('\n'), ['0.1.0-alpha.3', 'f']);
} finally {
  // The target may never have received its database tuple if preparation failed.
  for (const directory of [maintained, previous]) {
    spawnSync(
      'docker',
      [
        'compose',
        '--project-name',
        project,
        'down',
        '--remove-orphans',
        '--volumes',
      ],
      { cwd: directory, stdio: 'ignore' },
    );
  }
  // The installer owns its bind root and package files. Use the fixture image
  // without its application entry point to remove only this fixture's state.
  if (spawnSync('test', ['-d', join(maintained, 'deploy')]).status === 0) {
    const cleanup = spawnSync(
      'docker',
      [
        'run',
        '--rm',
        '--network',
        'none',
        '--user',
        '0:0',
        '--volume',
        join(maintained, 'deploy') + ':/test-deploy',
        '--entrypoint',
        'python',
        candidate,
        '-c',
        "from pathlib import Path; import shutil; [shutil.rmtree(p) if p.is_dir() else p.unlink() for p in Path('/test-deploy').iterdir()]",
      ],
      { stdio: 'ignore' },
    );
    assert.equal(cleanup.status, 0);
  }
  rmSync(scratch, { recursive: true, force: true });
}
