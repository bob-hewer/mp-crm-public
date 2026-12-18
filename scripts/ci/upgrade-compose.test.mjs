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

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'mp-crm-transition-test-'));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  writeFileSync(join(directory, 'compose.yaml'), compose);
  writeFileSync(join(directory, '.env'), env);
  const names = ['server', 'proxy', 'install'];
  const services = {};
  const actions = [];
  let active;
  let pulled;
  let initial = true;
  let dumps = 0;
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
      launch(source, names);
    },
    cli(command) {
      if (command === 'version') return 'mpcrm version ' + active.version;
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
          return initial
            ? 'Applying installation migrations through mpcrm migrate --start.'
            : '';
        case 'exec':
          return args[1] === 'db'
            ? `\\restrict key${++dumps}\nCREATE TABLE example;\n\\unrestrict key${dumps}`
            : 'identity';
        case 'pull':
          pulled = [candidate, source].find(
            (release) => selected() === local + ':' + release.version,
          );
          actions.push(['pull', pulled.id]);
          return;
        case 'up':
          initial = false;
          launch(pulled, args.includes('server') ? ['server'] : names);
          actions.push(['up', active.id]);
          pulled = undefined;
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
      exerciseTransition(directory, instance, source, candidate, local),
  };
}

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
