import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { exerciseTransition, upgradeFiles } from './upgrade-compose.mjs';

const repository = 'ghcr.io/bob-hewer/mp-crm-public';
const source = {
  version: '0.1.0-alpha.3',
  image: repository + '@sha256:' + '1'.repeat(64),
  id: 'old',
};
const candidate = { version: '0.1.0-alpha.4', id: 'new' };
const alpha5 = { version: '0.1.0-alpha.5', id: 'access' };
const alpha6 = { version: '0.1.0-alpha.6', id: 'latest' };
const alpha7 = { version: '0.1.0-alpha.7', id: 'formula' };
const beta2 = { version: '0.1.0-beta.2', id: 'calendar' };
const beta1 = { version: '0.1.0-beta.1', id: 'catalog' };
const directoryLayoutVersions = [alpha5, alpha6, alpha7, beta1, beta2];
const directoryCompose = readFileSync(
  new URL('../../deploy/go-production/compose.yaml', import.meta.url),
  'utf8',
);
const local = '127.0.0.1:5001/mp-crm';
const compose = `name: crm
x-crm-image: &crm-image ${source.image}
services:
  server:
    image: *crm-image
  install:
    image: *crm-image
  proxy:
    image: *crm-image
    networks: [default, external-web]
`;
const env = 'COMPOSE_PROJECT_NAME=crm\nHTTP_PORT=3200\n';
const taggedCompose = compose.replace(
  source.image,
  '${MP_CRM_IMAGE_REPOSITORY}:${MP_CRM_IMAGE_TAG}',
);
const taggedEnv =
  env +
  'MP_CRM_IMAGE_REPOSITORY=' +
  local +
  '\nMP_CRM_IMAGE_TAG=' +
  candidate.version +
  '\n';

test('replacing the published image anchor preserves proxy settings and appends two settings', () => {
  const files = upgradeFiles(compose, env, source);
  assert.equal(
    files.compose,
    compose
      .replace(/^x-crm-image: .*\n/m, '')
      .replaceAll(
        '*crm-image',
        '${MP_CRM_IMAGE_REPOSITORY}:${MP_CRM_IMAGE_TAG}',
      ),
  );
  assert.equal(
    files.env(candidate.version),
    env +
      'MP_CRM_IMAGE_REPOSITORY=ghcr.io/bob-hewer/mp-crm-public\nMP_CRM_IMAGE_TAG=0.1.0-alpha.4\n',
  );
  assert.equal(
    files.env(source.version, local),
    files
      .env(candidate.version, local)
      .replace(candidate.version, source.version),
  );
  assert.throws(() =>
    upgradeFiles(compose, env, { ...source, image: 'another-image' }),
  );
  assert.throws(() => upgradeFiles(compose + compose, env, source));
  assert.throws(() =>
    upgradeFiles(compose, env + 'MP_CRM_IMAGE_TAG=existing\n', source),
  );
});

test('the alpha.4 archive keeps its existing image anchor, mounts and settings', () => {
  const files = upgradeFiles(taggedCompose, taggedEnv, candidate);
  assert.equal(files.compose, taggedCompose);
  assert.equal(
    files.env(alpha5.version, local),
    taggedEnv.replace(candidate.version, alpha5.version),
  );
  assert.throws(() =>
    upgradeFiles(
      taggedCompose,
      taggedEnv + 'MP_CRM_IMAGE_TAG=second\n',
      candidate,
    ),
  );
  assert.throws(() => upgradeFiles(taggedCompose, env, candidate));
});

test('alpha.5 retains the directory mounts and updates all four application services together', () => {
  const initial = taggedEnv.replace(candidate.version, alpha5.version);
  const files = upgradeFiles(directoryCompose, initial, alpha5);
  assert.equal(files.compose, directoryCompose);
  assert.equal(
    files.env(alpha6.version, local),
    initial.replace(alpha5.version, alpha6.version),
  );
  assert.throws(() => upgradeFiles(taggedCompose, initial, alpha5));
  assert.throws(() =>
    upgradeFiles(
      directoryCompose.replace(/    image: .+/, '    image: stale'),
      initial,
      alpha5,
    ),
  );
  assert.throws(() => upgradeFiles(directoryCompose, env, alpha5));
});

test('alpha.6 retains direct image references and updates all four application services together', () => {
  const initial = taggedEnv.replace(candidate.version, alpha6.version);
  const files = upgradeFiles(directoryCompose, initial, alpha6);
  assert.equal(files.compose, directoryCompose);
  assert.equal(
    files.env(alpha7.version, local),
    initial.replace(alpha6.version, alpha7.version),
  );
});

const migratedSchema = `CREATE TABLE mpcrm_records.transfer_history (
    id uuid NOT NULL
);
CREATE TABLE mpcrm_iam.registration (
    card_opening_migrated boolean DEFAULT true NOT NULL,
    workflow_action_store oid NOT NULL,
    outgoing_action_store oid NOT NULL,
    task_column_rules_store regclass NOT NULL
);
CREATE TABLE mpcrm_records.task_column_rules (
    stage_id uuid NOT NULL,
    property text NOT NULL,
    value jsonb NOT NULL
);
CREATE TABLE mpcrm_records.comments (
    version bigint NOT NULL,
    status text NOT NULL
);
CREATE TABLE mpcrm_records.workflow_actions (
    settings jsonb NOT NULL,
    outgoing_id uuid
);
CREATE TABLE mpcrm_records.workflow_runs (
    action_settings jsonb
);
CREATE TABLE mpcrm_records.outgoing_rules (
    primary_since bigint NOT NULL,
    additional_since bigint
);
CREATE TABLE mpcrm_records.outgoing_launches (
    settings jsonb NOT NULL,
    frame jsonb NOT NULL
);
CREATE TABLE mpcrm_records.http_quotas (
    endpoint_digest bytea NOT NULL
);
CREATE TABLE mpcrm_records.inbox (
    webhook_id uuid
);
CREATE TABLE mpcrm_records.search_documents (
    content text NOT NULL
);
CREATE TABLE mpcrm_jobs.jobs (
    serial_key text
);
CREATE TABLE mpcrm_filestore.connections (
    oauth boolean DEFAULT false NOT NULL
);
`;

const taskSchema = `CREATE TABLE mpcrm_data.obj_task (
    a_reminder_minutes bigint,
    a_reminder_offsets jsonb
);
`;
const revision = 'a'.repeat(64);

function fixture(
  t,
  previous = source,
  next = candidate,
  schema = migratedSchema,
) {
  const directory = mkdtempSync(join(tmpdir(), 'mp-crm-transition-test-'));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const tagged = previous !== source;
  const directories = directoryLayoutVersions.includes(previous);
  writeFileSync(
    join(directory, 'compose.yaml'),
    directories ? directoryCompose : tagged ? taggedCompose : compose,
  );
  writeFileSync(
    join(directory, '.env'),
    tagged ? taggedEnv.replace(candidate.version, previous.version) : env,
  );
  const names = ['server', 'proxy', 'install'];
  if (directories) names.push('prepare');
  const services = {};
  const actions = [];
  let active;
  let pulled;
  let initial = true;
  let dumps = 0;
  let migrated = directories;
  let catalog = previous === beta1;
  let applied = false;
  function selected() {
    const settings = readFileSync(join(directory, '.env'), 'utf8');
    const registry = /^MP_CRM_IMAGE_REPOSITORY=(.+)$/m.exec(settings)?.[1];
    const version = /^MP_CRM_IMAGE_TAG=(.+)$/m.exec(settings)?.[1];
    return version ? registry + ':' + version : source.image;
  }
  function launch(release, members) {
    active = release;
    for (const name of members)
      services[name] = {
        Image: release.id,
        State: {
          Status:
            name === 'install' || name === 'prepare' ? 'exited' : 'running',
          ExitCode: 0,
          Health: { Status: 'healthy' },
        },
      };
  }
  const instance = {
    project: 'crm',
    start() {
      launch(previous, names);
    },
    backup() {
      actions.push(['backup', active.id]);
    },
    cli(command) {
      if (command === 'version') return 'mpcrm version ' + active.version;
      if (command === 'migrate' && active === beta1 && !catalog)
        return 'required';
      if (
        command === 'migrate' &&
        [alpha5, alpha6, alpha7].includes(active) &&
        !migrated
      )
        return 'required';
      if (command === 'migrate') return 'current';
      return catalog ? revision : 'metadata';
    },
    exec(command, ...args) {
      assert.equal(command, 'inspect');
      const { Image, State } = services[args.at(-1)];
      return [Image, State.Status, State.ExitCode, State.Health?.Status].join(
        ' ',
      );
    },
    compose(command, ...args) {
      switch (command) {
        case 'config':
          return JSON.stringify({
            name: 'crm',
            services: Object.fromEntries(
              names.map((name) => [name, { image: selected() }]),
            ),
          });
        case 'ps':
          return args.at(-1);
        case 'logs':
          return initial || applied
            ? 'Applying installation migrations through mpcrm migrate --start.\nMetadata revision: metadata'
            : 'Metadata revision: metadata';
        case 'exec':
          if (args.at(-1).endsWith('/ContainerSave.json')) {
            assert.equal(args[4], catalog ? 'test ! -e "$1"' : 'test -s "$1"');
            actions.push([catalog ? 'retired' : 'legacy', active.id]);
            return '';
          }
          if (args[1] === 'db' && args[4].includes('psql')) {
            assert.ok(catalog);
            return revision;
          }
          if (args[1] === 'db' && catalog) return schema + taskSchema;
          if (args[1] === 'db' && migrated) return schema;
          return args[1] === 'db'
            ? `\\restrict key${++dumps}\nCREATE TABLE example;\n\\unrestrict key${dumps}`
            : 'identity';
        case 'pull':
          pulled = [previous, next].find(
            (release) => selected() === local + ':' + release.version,
          );
          actions.push(['pull', pulled.id]);
          return;
        case 'up':
          initial = false;
          if ([beta1, beta2].includes(pulled) && !args.includes('server')) {
            applied = !catalog;
            catalog = true;
            migrated = true;
          } else if (
            [alpha5, alpha6, alpha7].includes(pulled) &&
            !args.includes('server')
          ) {
            applied = !migrated;
            migrated = true;
          }
          launch(pulled, args.includes('server') ? ['server'] : names);
          actions.push(['up', active.id]);
          pulled = undefined;
          return;
        case 'rm':
          pulled = active;
          actions.push(['recreate', active.id]);
          return;
        case 'stop':
          services[args[0]].State.Status = 'exited';
          return;
        case 'kill':
          services[args[0]].State = { Status: 'exited', ExitCode: 137 };
          actions.push(['kill', args[0]]);
          return;
        default:
          assert.fail(command);
      }
    },
    verifyData(stage) {
      actions.push([stage, active.id]);
    },
  };
  return {
    instance,
    actions,
    services,
    run: () =>
      exerciseTransition(directory, instance, previous, next, local, {
        source: previous.version,
        forward: next.version,
        rollback: next === candidate ? previous.version : null,
      }),
  };
}

for (const [previous, next] of [
  [source, alpha5],
  [candidate, alpha5],
  [source, alpha6],
  [candidate, alpha6],
  [alpha5, alpha6],
  [source, alpha7],
  [candidate, alpha7],
  [alpha5, alpha7],
  [alpha6, alpha7],
  ...[source, candidate, alpha5, alpha6, alpha7].map((previous) => [
    previous,
    beta1,
  ]),
]) {
  test(
    next.version +
      ' recovers an interrupted update from ' +
      previous.version +
      ' and restarts without another migration',
    async (t) => {
      const { run, actions } = fixture(t, previous, next);
      const result = await run();
      assert.equal(result.verification.backupRecovery, 'passed');
      assert.deepEqual(result.interruptedTransition, {
        source: previous.version,
        forward: next.version,
        after: 'server',
        signal: 'SIGKILL',
        status: 'passed',
      });
      const { sourceSchemaDigest, schemaDigest } = result.verification;
      assert.match(sourceSchemaDigest, /^sha256:[a-f0-9]{64}$/);
      if (next !== beta1 && (previous === alpha5 || previous === alpha6))
        assert.equal(sourceSchemaDigest, schemaDigest);
      else assert.notEqual(sourceSchemaDigest, schemaDigest);
      assert.deepEqual(actions, [
        ['setup', previous.id],
        ['write', previous.id],
        ...(next === beta1
          ? [
              ['legacy', previous.id],
              ['legacy-reminder', previous.id],
            ]
          : []),
        ['backup', previous.id],
        ['pull', next.id],
        ['up', next.id],
        ['kill', 'server'],
        ['pull', next.id],
        ['up', next.id],
        ...(next === beta1 ? [['retired', next.id]] : []),
        ['restart', next.id],
        ...(next === beta1 ? [['extend-reminder', next.id]] : []),
        ['write', next.id],
        ['recreate', next.id],
        ['up', next.id],
        ...(next === beta1 ? [['retired', next.id]] : []),
        ['restart', next.id],
        ...(next === beta1 ? [['check-reminder', next.id]] : []),
        ['write', next.id],
      ]);
    },
  );
}

test('beta.2 retains the beta.1 catalog and schema across both starts', async (t) => {
  const { run, actions } = fixture(t, beta1, beta2);
  const { verification } = await run();
  assert.equal(verification.sourceSchemaDigest, verification.schemaDigest);
  assert.equal(verification.backupRecovery, 'passed');
  assert.deepEqual(
    actions.filter(([action]) =>
      ['retired', 'legacy', 'check-reminder'].includes(action),
    ),
    [
      ['retired', beta1.id],
      ['retired', beta2.id],
      ['retired', beta2.id],
      ['check-reminder', beta2.id],
    ],
  );
});

test('beta.1 rejects an incomplete PostgreSQL catalog or missing task reminders after either start', async (t) => {
  for (const pass of [1, 2]) {
    for (const drift of ['catalog', 'task', 'nullable']) {
      const { instance, run } = fixture(t, alpha7, beta1);
      const original = instance.compose;
      let checks = 0;
      instance.compose = (command, ...args) => {
        const output = original(command, ...args);
        if (command !== 'exec' || args[1] !== 'db') return output;
        if (drift === 'catalog') {
          if (args[4].includes('psql') && ++checks === pass) return 'wrong';
        } else if (output.includes(taskSchema) && ++checks === pass) {
          return drift === 'task'
            ? output.replace('obj_task', 'obj_unrelated')
            : output.replace(
                'a_reminder_offsets jsonb',
                'a_reminder_offsets jsonb NOT NULL',
              );
        }
        return output;
      };
      await assert.rejects(
        run,
        drift === 'catalog' ? /PostgreSQL catalog/ : /a_reminder_offsets/,
      );
    }
  }
});

test('alpha.7 rejects an unsafe update from alpha.6 without a recoverable backup', async (t) => {
  const failure = fixture(t, alpha6, alpha7);
  failure.instance.backup = () => assert.fail('restore failed');
  await assert.rejects(failure.run, /restore failed/);
  assert.ok(!failure.actions.some(([action]) => action === 'pull'));
});

test('alpha.6 rejects an unsafe update from alpha.5 even without a schema migration', async (t) => {
  const failure = fixture(t, alpha5, alpha6);
  failure.instance.backup = () => assert.fail('restore failed');
  await assert.rejects(failure.run, /restore failed/);
  assert.ok(!failure.actions.some(([action]) => action === 'pull'));
  for (const drift of ['prepare', 'migration', 'metadata']) {
    const { instance, services, run } = fixture(t, alpha5, alpha6);
    const original = instance.compose;
    instance.compose = (command, ...args) => {
      const result = original(command, ...args);
      if (drift === 'prepare' && command === 'up')
        services.prepare.Image = alpha5.id;
      if (
        drift === 'migration' &&
        command === 'logs' &&
        services.server.Image === alpha6.id
      )
        return 'Applying installation migrations through mpcrm migrate --start.';
      return result;
    };
    const cli = instance.cli;
    if (drift === 'metadata')
      instance.cli = (command, ...args) =>
        command === 'metadata' && services.server.Image === alpha6.id
          ? 'changed'
          : cli(command, ...args);
    await assert.rejects(
      run,
      drift === 'metadata'
        ? /Schema, metadata/
        : drift === 'migration'
          ? /1 !== 0/
          : /access.*latest/s,
    );
  }
});

test('an empty installer log does not prove a migration-free alpha.6 upgrade', async (t) => {
  const { instance, services, run } = fixture(t, alpha5, alpha6);
  const original = instance.compose;
  instance.compose = (command, ...args) =>
    command === 'logs' && services.server.Image === alpha6.id
      ? ''
      : original(command, ...args);
  await assert.rejects(run, /Missing installer completion/);
});

test('alpha.5 rejects incomplete migrations even when the installer reports success', async (t) => {
  for (const column of [
    'workflow_action_store oid',
    'outgoing_action_store oid',
    'task_column_rules_store regclass',
    'stage_id uuid',
    'property text',
    'value jsonb',
    'outgoing_id uuid',
    'action_settings jsonb',
    'additional_since bigint',
    'frame jsonb',
    'endpoint_digest bytea',
    'webhook_id uuid',
    'content text',
    'serial_key text',
    'oauth boolean',
  ]) {
    // A matching column in another table must not satisfy the check.
    const schema =
      migratedSchema.replace(column, 'unrelated text') +
      `CREATE TABLE mpcrm_records.other (\n    ${column}\n);\n`;
    await assert.rejects(
      fixture(t, candidate, alpha5, schema).run,
      new RegExp(column),
    );
  }
});

test('alpha.5 cannot proceed without a verified backup or a pending migration', async (t) => {
  const failed = fixture(t, candidate, alpha5);
  failed.instance.backup = () => assert.fail('restore failed');
  await assert.rejects(failed.run, /restore failed/);
  assert.ok(!failed.actions.some(([action]) => action === 'pull'));
  const missing = fixture(t, source, alpha5);
  const cli = missing.instance.cli;
  missing.instance.cli = (command, ...args) =>
    command === 'migrate' ? 'current' : cli(command, ...args);
  await assert.rejects(missing.run, /current.*required/s);
});

test('the drill exercises writes in both directions and retries the interrupted pull and up on the same project', async (t) => {
  const { run, actions } = fixture(t);
  const result = await run();
  assert.equal(result.interruptedTransition.status, 'passed');
  assert.deepEqual(actions, [
    ['setup', 'old'],
    ['write', 'old'],
    ['pull', 'new'],
    ['up', 'new'],
    ['restart', 'new'],
    ['write', 'new'],
    ['pull', 'old'],
    ['up', 'old'],
    ['restart', 'old'],
    ['write', 'old'],
    ['pull', 'new'],
    ['up', 'new'],
    ['kill', 'server'],
    ['pull', 'new'],
    ['up', 'new'],
    ['restart', 'new'],
    ['write', 'new'],
  ]);
});

test('a stale running image or changed schema fails qualification even after a successful Compose up', async (t) => {
  for (const drift of ['proxy', 'schema']) {
    const { run, instance, services } = fixture(t);
    const original = instance.compose;
    instance.compose = (command, ...args) => {
      const result = original(command, ...args);
      if (drift === 'proxy' && command === 'up')
        services.proxy.Image = source.id;
      if (
        drift === 'schema' &&
        command === 'exec' &&
        args[1] === 'db' &&
        services.server.Image === candidate.id
      )
        return result + '\nALTER TABLE example ADD COLUMN changed boolean;';
      return result;
    };
    await assert.rejects(
      run,
      drift === 'schema' ? /Schema, metadata/ : /old.*new/s,
    );
  }
});
