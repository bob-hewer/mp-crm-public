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
const alpha5 = { version: '0.1.0-alpha.5', id: 'latest' };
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
  const files = upgradeFiles(compose, env, source.image);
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
  assert.throws(() => upgradeFiles(compose, env, 'another-image'));
  assert.throws(() => upgradeFiles(compose + compose, env, source.image));
  assert.throws(() =>
    upgradeFiles(compose, env + 'MP_CRM_IMAGE_TAG=existing\n', source.image),
  );
});

test('the alpha.4 archive keeps its existing image anchor, mounts and settings', () => {
  const files = upgradeFiles(taggedCompose, taggedEnv, source.image, true);
  assert.equal(files.compose, taggedCompose);
  assert.equal(
    files.env(alpha5.version, local),
    taggedEnv.replace(candidate.version, alpha5.version),
  );
  assert.throws(() =>
    upgradeFiles(
      taggedCompose,
      taggedEnv + 'MP_CRM_IMAGE_TAG=second\n',
      source.image,
      true,
    ),
  );
  assert.throws(() => upgradeFiles(taggedCompose, env, source.image, true));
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

function fixture(
  t,
  previous = source,
  next = candidate,
  schema = migratedSchema,
) {
  const directory = mkdtempSync(join(tmpdir(), 'mp-crm-transition-test-'));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const tagged = previous === candidate;
  writeFileSync(
    join(directory, 'compose.yaml'),
    tagged ? taggedCompose : compose,
  );
  writeFileSync(join(directory, '.env'), tagged ? taggedEnv : env);
  const names = ['server', 'proxy', 'install'];
  const services = {};
  const actions = [];
  let active;
  let pulled;
  let initial = true;
  let dumps = 0;
  let migrated = false;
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
          Status: name === 'install' ? 'exited' : 'running',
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
      if (command === 'migrate' && active === alpha5 && !migrated)
        return 'required';
      if (command === 'migrate') return 'current';
      return 'metadata';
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
            ? 'Applying installation migrations through mpcrm migrate --start.'
            : '';
        case 'exec':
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
          if (pulled === alpha5 && !args.includes('server')) {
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
        rollback: next === alpha5 ? null : previous.version,
      }),
  };
}

for (const previous of [source, candidate]) {
  test(
    'alpha.5 recovers an interrupted migration from ' +
      previous.version +
      ' and starts again without repeating it',
    async (t) => {
      const { run, actions } = fixture(t, previous, alpha5);
      const result = await run();
      assert.equal(result.verification.backupRecovery, 'passed');
      assert.notEqual(
        result.verification.sourceSchemaDigest,
        result.verification.schemaDigest,
      );
      assert.deepEqual(actions, [
        ['setup', previous.id],
        ['write', previous.id],
        ['backup', previous.id],
        ['pull', alpha5.id],
        ['up', alpha5.id],
        ['kill', 'server'],
        ['pull', alpha5.id],
        ['up', alpha5.id],
        ['restart', alpha5.id],
        ['write', alpha5.id],
        ['recreate', alpha5.id],
        ['up', alpha5.id],
        ['restart', alpha5.id],
        ['write', alpha5.id],
      ]);
    },
  );
}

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
