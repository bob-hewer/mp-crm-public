import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { sha256 } from './deployment-artifact.mjs';

const repository = 'ghcr.io/bob-hewer/mp-crm-public';
const anchor = 'x-crm-image: &crm-image ';
const services = ['server', 'install', 'proxy'];

// Do not regenerate the old installation from the candidate's templates.
// All other lines, including any operator-specific settings, stay in place.
export function upgradeFiles(compose, env, sourceImage) {
  assert.deepEqual(compose.match(/^x-crm-image:.*$/gm), [anchor + sourceImage]);
  assert.equal(
    compose.match(/^    image: \*crm-image$/gm)?.length,
    services.length,
  );
  assert.doesNotMatch(
    env,
    /^\s*(?:export\s+)?MP_CRM_IMAGE_(REPOSITORY|TAG)\s*=/m,
  );
  const settings = env.endsWith('\n') ? env : env + '\n';
  return {
    compose: compose
      .replace(anchor + sourceImage + '\n', '')
      .replaceAll(
        'image: *crm-image',
        'image: ${MP_CRM_IMAGE_REPOSITORY}:${MP_CRM_IMAGE_TAG}',
      ),
    env: (version, registry = repository) =>
      settings +
      `MP_CRM_IMAGE_REPOSITORY=${registry}\nMP_CRM_IMAGE_TAG=${version}\n`,
  };
}

function imageId(run, release, revision) {
  const [image] = JSON.parse(
    run('docker', ['image', 'inspect', release.image]),
  );
  assert.match(image.Id, /^sha256:[0-9a-f]{64}$/);
  assert.equal(
    image.Config.Labels['org.opencontainers.image.revision'],
    revision,
  );
  if (release.image.includes('@')) {
    assert.ok(image.RepoDigests.includes(release.image));
    assert.equal(
      image.Config.Labels['org.opencontainers.image.version'],
      release.version,
    );
  }
  return image.Id;
}

// The public version tag may not exist until the entire qualification passes.
// Publish only to a disposable loopback registry and compare the actual image
// IDs after each Compose pull, even when a registry re-encodes the manifest.
async function withRegistry(run, releases, exercise) {
  const docker = (...args) => run('docker', args).trim();
  const id = docker(
    'run',
    '--detach',
    '--publish',
    '127.0.0.1::5000',
    'registry:3',
  );
  const tags = [];
  try {
    const address = docker('port', id, '5000/tcp');
    assert.match(address, /^127\.0\.0\.1:[1-9]\d{0,4}$/);
    run('curl', [
      '--noproxy',
      '*',
      '--retry',
      '5',
      '--retry-connrefused',
      '--max-time',
      '5',
      '-fsS',
      'http://' + address + '/v2/',
    ]);
    const local = address + '/mp-crm';
    for (const release of releases) {
      const tag = local + ':' + release.version;
      assert.equal(docker('image', 'ls', '--quiet', tag), '');
      docker('tag', release.id, tag);
      tags.push(tag);
      docker('push', tag);
    }
    return await exercise(local);
  } finally {
    try {
      if (tags.length) docker('image', 'rm', ...tags);
    } finally {
      docker('rm', '--force', '--volumes', id);
    }
  }
}

function snapshot({ compose, cli }) {
  // pg_dump writes a random psql restriction key around every plain dump.
  const schema = compose(
    'exec',
    '-T',
    'db',
    'sh',
    '-ec',
    'PGPASSWORD="$DB_PASSWORD" pg_dump -w -h 127.0.0.1 -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" --schema-only',
  ).replace(/^\\(?:un)?restrict [A-Za-z0-9]+$/gm, '');
  assert.match(schema, /CREATE TABLE /);
  const identity = compose(
    'exec',
    '-T',
    'server',
    'sh',
    '-ec',
    'cd /var/lib/mpcrm/mpcrm && sha256sum filestore/key webhooks/key sessions/identity metadata/installed storage-data/.mpcrm-volume',
  );
  return {
    schema: sha256(schema),
    identity: sha256(identity),
    metadata: cli('metadata', 'status'),
  };
}

function checkSelection({ compose, project }, image) {
  const config = JSON.parse(compose('config', '--format', 'json'));
  assert.equal(config.name, project);
  for (const name of services) assert.equal(config.services[name].image, image);
}

function container({ compose, exec }, service, checkHealth = false) {
  const id = compose('ps', '-aq', service);
  const [image, status, code, health] = exec(
    'inspect',
    '--format',
    '{{.Image}} {{.State.Status}} {{.State.ExitCode}}' +
      (checkHealth ? ' {{.State.Health.Status}}' : ''),
    id,
  ).split(' ');
  return { image, status, code: Number(code), health };
}

async function checkReady(instance, release, migrations) {
  const { compose, cli } = instance;
  const installer = container(instance, 'install');
  assert.equal(installer.image, release.id);
  assert.equal(installer.status, 'exited');
  assert.equal(installer.code, 0);
  const log = compose('logs', '--no-log-prefix', '--no-color', 'install');
  assert.equal(
    log.split('Applying installation migrations through mpcrm migrate --start.')
      .length - 1,
    migrations,
  );
  for (const name of ['server', 'proxy']) {
    const deadline = Date.now() + 120000;
    while (true) {
      const running = container(instance, name, true);
      assert.equal(running.image, release.id);
      assert.equal(running.status, 'running');
      if (running.health === 'healthy') break;
      assert.ok(Date.now() < deadline, name + ' did not become healthy');
      await sleep(1000);
    }
  }
  assert.equal(cli('version'), 'mpcrm version ' + release.version);
  assert.equal(cli('migrate', 'status'), 'current');
}

// Install once and keep that same project and all its volumes through both
// directions. Every write also re-reads all earlier records and the Redis draft.
export async function exerciseTransition(
  directory,
  instance,
  source,
  candidate,
  local,
) {
  const { compose, cli, verifyData, start } = instance;
  const file = join(directory, 'compose.yaml');
  const environment = join(directory, '.env');
  checkSelection(instance, source.image);
  start('--wait', '--wait-timeout', '600');
  await checkReady(instance, source, 1);
  cli(
    'metadata',
    'save',
    cli('metadata', 'status'),
    '{"ContainerSave":{"fields":{"name":{"type":"short_text"},"files":{"type":"attachments"}}}}',
  );
  verifyData('setup');
  verifyData('write');
  const initial = snapshot(instance);
  const files = upgradeFiles(
    readFileSync(file, 'utf8'),
    readFileSync(environment, 'utf8'),
    source.image,
  );
  writeFileSync(file, files.compose);
  writeFileSync(environment, files.env(candidate.version));
  checkSelection(instance, repository + ':' + candidate.version);

  async function deploy(release, interrupt = false) {
    writeFileSync(environment, files.env(release.version, local));
    checkSelection(instance, local + ':' + release.version);
    if (interrupt) {
      // Stop midway through replacement: the new daemon has opened the
      // existing storage, but installation and proxy still belong to alpha.3.
      compose('pull');
      compose('stop', 'proxy');
      compose('up', '-d', '--wait', '--wait-timeout', '180', 'server');
      assert.equal(container(instance, 'server').image, candidate.id);
      for (const service of ['install', 'proxy'])
        assert.equal(container(instance, service).image, source.id);
      compose('kill', 'server');
      const stopped = container(instance, 'server');
      assert.equal(stopped.status, 'exited');
      assert.equal(stopped.code, 137);
    }
    compose('pull');
    compose('up', '-d');
    await checkReady(instance, release, 0);
    assert.deepEqual(
      snapshot(instance),
      initial,
      'Schema, metadata or persistent installation identity changed',
    );
    verifyData('restart');
    verifyData('write');
  }
  await deploy(candidate);
  await deploy(source);
  await deploy(candidate, true);
  return {
    verification: {
      sourceId: source.id,
      candidateId: candidate.id,
      schemaDigest: initial.schema,
      metadataRevision: initial.metadata,
      status: 'passed',
    },
    interruptedTransition: {
      source: source.version,
      forward: candidate.version,
      after: 'server',
      signal: 'SIGKILL',
      status: 'passed',
    },
  };
}

export async function verifyComposeTransition(run, previous, next) {
  const { installation } = await import('./lifecycle.mjs');
  const directory = mkdtempSync(join(tmpdir(), 'mp-crm-transition-'));
  try {
    const image = run('python3', [
      '-I',
      'deploy/release.py',
      'fetch',
      previous.version,
      directory,
    ]).trim();
    assert.equal(image, previous.image);
    assert.deepEqual(
      JSON.parse(readFileSync(join(directory, 'deploy/release.json'))),
      { image, version: previous.version, commit: previous.commit },
    );
    run('docker', ['pull', image]);
    const source = { ...previous, id: imageId(run, previous, previous.commit) };
    const candidate = {
      ...next,
      id: imageId(run, next, run('git', ['rev-parse', 'HEAD']).trim()),
    };
    assert.notEqual(source.id, candidate.id);
    return await withRegistry(run, [source, candidate], async (local) => {
      const instance = installation(directory, {});
      try {
        return await exerciseTransition(
          directory,
          instance,
          source,
          candidate,
          local,
        );
      } finally {
        instance.stop('--volumes');
      }
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
