import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { sha256 } from './deployment-artifact.mjs';
import { compareVersions } from './version.mjs';

const repository = 'ghcr.io/bob-hewer/mp-crm-public';
const anchor = 'x-crm-image: &crm-image ';
const taggedAnchor = '${MP_CRM_IMAGE_REPOSITORY}:${MP_CRM_IMAGE_TAG}';
const services = ['server', 'install', 'proxy'];
const pinned = '0.1.0-alpha.3';
const dataLayout = '0.1.0-alpha.5';
const preAccessMigration = new Set([pinned, '0.1.0-alpha.4']);
const postgresCatalog = '0.1.0-beta.1';
const usesDirectoryLayout = (version) =>
  compareVersions(version, dataLayout) >= 0;

// Do not regenerate the old installation from the candidate's templates.
// All other lines, including any operator-specific settings, stay in place.
export function upgradeFiles(compose, env, source) {
  const tagged = source.version !== pinned;
  if (usesDirectoryLayout(source.version)) {
    // The directory-based archive also pins the one-shot directory initializer.
    assert.doesNotMatch(compose, /^x-crm-image:/m);
    assert.equal(
      compose
        .split('\n')
        .filter((line) => line === '    image: ' + taggedAnchor).length,
      services.length + 1,
    );
  } else {
    assert.deepEqual(compose.match(/^x-crm-image:.*$/gm), [
      anchor + (tagged ? taggedAnchor : source.image),
    ]);
    assert.equal(
      compose.match(/^    image: \*crm-image$/gm)?.length,
      services.length,
    );
  }
  if (tagged) {
    const registryLine = /^MP_CRM_IMAGE_REPOSITORY=.+$/gm;
    const tagLine = /^MP_CRM_IMAGE_TAG=.+$/gm;
    assert.equal(env.match(registryLine)?.length, 1);
    assert.equal(env.match(tagLine)?.length, 1);
    return {
      compose,
      env: (version, registry = repository) =>
        env
          .replace(registryLine, 'MP_CRM_IMAGE_REPOSITORY=' + registry)
          .replace(tagLine, 'MP_CRM_IMAGE_TAG=' + version),
    };
  }
  assert.doesNotMatch(
    env,
    /^\s*(?:export\s+)?MP_CRM_IMAGE_(REPOSITORY|TAG)\s*=/m,
  );
  const settings = env.endsWith('\n') ? env : env + '\n';
  return {
    compose: compose
      .replace(anchor + source.image + '\n', '')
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
      // Docker can accept and reset the connection before the registry is
      // ready. Retry this read-only readiness probe for either startup race.
      '--retry-all-errors',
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

// Check each column in its own pg_dump table definition. A legacy command
// can still use its published workflow until first saved as a separate action,
// so a newly registered action store may legitimately contain no rows.
function checkMigratedSchema(schema, databaseCatalog) {
  const tables = new Map();
  for (const [, table, definition] of schema.matchAll(
    /^CREATE TABLE (mpcrm_\w+\.\w+) \(\n([\s\S]*?)^\);/gm,
  ))
    tables.set(table, definition);

  const required = {
    'mpcrm_iam.registration': [
      'card_opening_migrated boolean',
      'workflow_action_store oid',
      'outgoing_action_store oid',
      'task_column_rules_store regclass',
    ],
    'mpcrm_records.task_column_rules': [
      'stage_id uuid',
      'property text',
      'value jsonb',
    ],
    'mpcrm_records.transfer_history': ['id uuid'],
    'mpcrm_records.comments': ['version bigint', 'status text'],
    'mpcrm_records.workflow_actions': ['settings jsonb', 'outgoing_id uuid'],
    'mpcrm_records.workflow_runs': ['action_settings jsonb'],
    'mpcrm_records.outgoing_rules': [
      'primary_since bigint',
      'additional_since bigint',
    ],
    'mpcrm_records.outgoing_launches': ['settings jsonb', 'frame jsonb'],
    'mpcrm_records.http_quotas': ['endpoint_digest bytea'],
    'mpcrm_records.inbox': ['webhook_id uuid'],
    'mpcrm_records.search_documents': ['content text'],
    'mpcrm_jobs.jobs': ['serial_key text'],
    'mpcrm_filestore.connections': ['oauth boolean'],
  };
  for (const [table, columns] of Object.entries(required))
    for (const column of columns)
      assert.match(
        tables.get(table) ?? '',
        new RegExp(`^ +${column}\\b`, 'm'),
        `Expected ${table}.${column} after migration`,
      );
  if (databaseCatalog)
    assert.match(
      tables.get('mpcrm_data.obj_task') ?? '',
      /^ +a_reminder_offsets jsonb,?$/m,
      'Expected nullable mpcrm_data.obj_task.a_reminder_offsets after migration',
    );
}

// This object was created by the source release through the metadata CLI.
// Its custom definition must survive in the accepted PostgreSQL catalog,
// with neither a pending cleanup receipt nor a working JSON file left over.
const legacyObject =
  '/var/lib/mpcrm/mpcrm/custom/metadata/definition/objects/ContainerSave.json';
function checkDatabaseCatalog(compose, revision) {
  const accepted = compose(
    'exec',
    '-T',
    'db',
    'sh',
    '-ec',
    'PGPASSWORD="$DB_PASSWORD" psql -XwAtq -h 127.0.0.1 -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 -c "$1"',
    'catalog',
    `SELECT c.digest FROM mpcrm_metadata.catalog_revision c
     JOIN mpcrm_data.publication_state p USING (singleton, digest)
     WHERE c.singleton AND to_regclass('mpcrm_metadata.accepted_sources') IS NULL
       AND NOT EXISTS (SELECT FROM mpcrm_metadata.legacy_sources)
       AND EXISTS (SELECT FROM mpcrm_metadata.definitions d
         JOIN mpcrm_metadata.entities e ON e.id=d.entity_id
         WHERE NOT d.factory AND d.section='definition/objects'
           AND e.kind='object' AND e.key='ContainerSave')`,
  );
  assert.equal(
    accepted,
    revision,
    'PostgreSQL catalog does not match the accepted custom metadata',
  );
  compose(
    'exec',
    '-T',
    'server',
    'sh',
    '-ec',
    'test ! -e "$1"',
    'catalog',
    legacyObject,
  );
}

function snapshot({ compose, cli }, version) {
  const databaseCatalog = compareVersions(version, postgresCatalog) >= 0;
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
  if (!preAccessMigration.has(version))
    checkMigratedSchema(schema, databaseCatalog);
  const identity = compose(
    'exec',
    '-T',
    'server',
    'sh',
    '-ec',
    'cd /var/lib/mpcrm/mpcrm && sha256sum filestore/key webhooks/key sessions/identity metadata/installed storage-data/.mpcrm-volume',
  );
  const metadata = cli('metadata', 'status');
  if (databaseCatalog) checkDatabaseCatalog(compose, metadata);
  return {
    schema: sha256(schema),
    identity: sha256(identity),
    metadata,
  };
}

function checkSelection({ compose, project }, image, directories) {
  const config = JSON.parse(compose('config', '--format', 'json'));
  assert.equal(config.name, project);
  for (const name of services) assert.equal(config.services[name].image, image);
  if (directories) assert.equal(config.services.prepare.image, image);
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

async function checkReady(instance, release, migrations, directories) {
  const { compose, cli } = instance;
  for (const name of directories ? ['prepare', 'install'] : ['install']) {
    const job = container(instance, name);
    assert.equal(job.image, release.id);
    assert.equal(job.status, 'exited');
    assert.equal(job.code, 0);
  }
  const log = compose('logs', '--no-log-prefix', '--no-color', 'install');
  assert.equal(
    log.split('Applying installation migrations through mpcrm migrate --start.')
      .length - 1,
    migrations,
  );
  if (directories)
    assert.match(
      log,
      /^Metadata revision: \S+/m,
      'Missing installer completion',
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

// A daemon with pending changes cannot become healthy until the separate
// installer runs. Wait for its control socket before interrupting the upgrade.
async function waitForMigration({ cli }) {
  const deadline = Date.now() + 120000;
  while (true) {
    let status;
    try {
      status = cli('migrate', 'status');
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await sleep(1000);
      continue;
    }
    assert.equal(status, 'required');
    return;
  }
}

// Install once and keep the original project and volumes. Every write also
// re-reads all earlier records, attachments and the Redis draft.
export async function exerciseTransition(
  directory,
  instance,
  source,
  candidate,
  local,
  route,
) {
  const directories = usesDirectoryLayout(source.version);
  const forwardOnly = route.rollback === null;
  const databaseCatalog =
    compareVersions(candidate.version, postgresCatalog) >= 0;
  const convertCatalog =
    databaseCatalog && compareVersions(source.version, postgresCatalog) < 0;
  // A direct upgrade across both changes still runs the standard installer once.
  const migrating =
    forwardOnly && (preAccessMigration.has(source.version) || convertCatalog);
  const { compose, cli, verifyData, start } = instance;
  const file = join(directory, 'compose.yaml');
  const environment = join(directory, '.env');
  checkSelection(
    instance,
    source.version === pinned ? source.image : local + ':' + source.version,
    directories,
  );
  start('--wait', '--wait-timeout', '600');
  await checkReady(instance, source, 1, directories);
  cli(
    'metadata',
    'save',
    cli('metadata', 'status'),
    '{"ContainerSave":{"fields":{"name":{"type":"short_text"},"files":{"type":"attachments"}}}}',
  );
  verifyData('setup');
  verifyData('write');
  if (convertCatalog) {
    compose(
      'exec',
      '-T',
      'server',
      'sh',
      '-ec',
      'test -s "$1"',
      'catalog',
      legacyObject,
    );
  }
  if (databaseCatalog) verifyData('legacy-reminder');
  if (forwardOnly) instance.backup();
  const initial = snapshot(instance, source.version);
  const files = upgradeFiles(
    readFileSync(file, 'utf8'),
    readFileSync(environment, 'utf8'),
    source,
  );
  writeFileSync(file, files.compose);
  writeFileSync(environment, files.env(candidate.version));
  checkSelection(instance, repository + ':' + candidate.version, directories);

  async function deploy(release, interrupt = false) {
    writeFileSync(environment, files.env(release.version, local));
    checkSelection(instance, local + ':' + release.version, directories);
    if (interrupt) {
      // Keep the previous installer and proxy until the retry.
      compose('pull');
      compose('stop', 'proxy');
      if (migrating) {
        compose('up', '-d', 'server');
        await waitForMigration(instance);
      } else compose('up', '-d', '--wait', '--wait-timeout', '180', 'server');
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
    await checkReady(instance, release, migrating ? 1 : 0, directories);
    const current = snapshot(instance, release.version);
    if (migrating) {
      assert.equal(
        current.identity,
        initial.identity,
        'Installation identity changed',
      );
      assert.notEqual(
        current.schema,
        initial.schema,
        'Expected a schema migration',
      );
      if (databaseCatalog)
        assert.notEqual(
          current.metadata,
          initial.metadata,
          'Expected the new catalog revision',
        );
    } else
      assert.deepEqual(
        current,
        initial,
        'Schema, metadata or persistent installation identity changed',
      );
    verifyData('restart');
    if (databaseCatalog) verifyData('extend-reminder');
    verifyData('write');
    return current;
  }
  if (!forwardOnly) {
    await deploy(candidate);
    await deploy(source);
  }
  const final = await deploy(candidate, true);
  if (forwardOnly) {
    // Fresh containers give the installer a fresh log. The original volumes
    // must be usable without running a second migration or losing new writes.
    compose('rm', '--stop', '--force', 'proxy', 'install', 'server');
    compose('up', '-d');
    await checkReady(instance, candidate, 0, directories);
    assert.deepEqual(snapshot(instance, candidate.version), final);
    verifyData('restart');
    if (databaseCatalog) verifyData('check-reminder');
    verifyData('write');
  }
  return {
    verification: {
      sourceId: source.id,
      candidateId: candidate.id,
      schemaDigest: final.schema,
      metadataRevision: final.metadata,
      ...(forwardOnly && {
        backupRecovery: 'passed',
        sourceSchemaDigest: initial.schema,
      }),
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

export async function verifyComposeTransition(
  run,
  previous,
  next,
  route,
  assets,
) {
  const { installation } = await import('./lifecycle.mjs');
  const directory = mkdtempSync(join(tmpdir(), 'mp-crm-transition-'));
  try {
    const image = run('python3', [
      '-I',
      'deploy/release.py',
      'unpack',
      previous.version,
      assets,
      directory,
    ]).trim();
    assert.equal(image, previous.image);
    assert.deepEqual(
      JSON.parse(readFileSync(join(directory, 'deploy/release.json'))),
      { image, version: previous.version, commit: previous.commit },
    );
    run('docker', ['pull', image]);
    if (next.commit) run('docker', ['pull', next.image]);
    const source = { ...previous, id: imageId(run, previous, previous.commit) };
    const candidate = {
      ...next,
      id: imageId(
        run,
        next,
        next.commit ?? run('git', ['rev-parse', 'HEAD']).trim(),
      ),
    };
    assert.notEqual(source.id, candidate.id);
    return await withRegistry(run, [source, candidate], async (local) => {
      const instance = installation(
        directory,
        source.version !== pinned
          ? {
              MP_CRM_IMAGE_REPOSITORY: local,
              MP_CRM_IMAGE_TAG: source.version,
            }
          : {},
      );
      // The backup CLI performs an isolated trial restore. Its archive omits
      // storage, so keep a separate copy during the same maintenance window.
      instance.backup = () => {
        instance.cli('maintenance', 'enter');
        try {
          const server = instance.compose('ps', '-q', 'server');
          instance.exec(
            'cp',
            server + ':/var/lib/mpcrm/mpcrm/storage-data',
            join(directory, 'storage-backup'),
          );
          run('python3', [
            '-I',
            'deploy/go-backup.py',
            'create',
            '--project',
            instance.project,
            '--secrets',
            join(directory, 'backup-secrets'),
            join(directory, 'backup'),
          ]);
        } finally {
          instance.cli('maintenance', 'leave');
        }
      };
      try {
        return await exerciseTransition(
          directory,
          instance,
          source,
          candidate,
          local,
          route,
        );
      } finally {
        instance.cleanup(source.id);
      }
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
