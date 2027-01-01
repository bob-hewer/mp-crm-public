import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { stageDeployment } from './deployment-files.mjs';
import { deploymentName, sha256 } from './deployment-artifact.mjs';
import { deploymentProtocolFloor } from './upgrade-drill.mjs';
import { verifyComposeTransition } from './upgrade-compose.mjs';

const project = 'bob-hewer/mp-crm-public';
const releases = (version) => ({
  draft: false,
  published_at: '2026-01-01T00:00:00Z',
  prerelease: version.startsWith('0.') || version.includes('-'),
  tag_name: 'v' + version,
  assets: [
    deploymentName(version),
    deploymentName(version) + '.sha256',
    'release-artifact.json',
  ].map((name) => ({ name, digest: 'sha256:' + '0'.repeat(64) })),
});

test('release installer discovers numeric channel order and validates each downloaded asset', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'mp-crm-release-install-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const command = (...args) =>
    spawnSync('python3', ['deploy/release.py', ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: temp + ':' + process.env.PATH },
    });
  // Supply GitHub API and asset responses via the downloader, including its
  // public digest field. The unpacked archive is produced by the real tar tool.
  const curl = join(temp, 'curl');
  writeFileSync(
    curl,
    `#!/usr/bin/env python3
import pathlib, sys
url = sys.argv[-1]
base = pathlib.Path(__file__).parent
if '/releases?' in url: file = 'list.json'
elif '/tags/' in url: file = 'tag.json'
else: file = url.rsplit('/', 1)[-1]
sys.stdout.buffer.write((base / file).read_bytes())
`,
  );
  chmodSync(curl, 0o700);
  const versions = ['0.11.0', '2.0.0-rc.2', '1.0.9', '1.0.10', '2.0.0-rc.10'];
  writeFileSync(
    join(temp, 'list.json'),
    JSON.stringify([
      ...versions.map(releases),
      releases('0.1.0-alpha.1'),
      releases('0.1.0-alpha.2'),
      releases(deploymentProtocolFloor),
      { ...releases('3.0.0'), draft: true },
      { ...releases('4.0.0'), assets: [] },
    ]),
  );
  assert.equal(
    command('list').stdout,
    '2.0.0-rc.10\tpreview\n2.0.0-rc.2\tpreview\n1.0.10\tstable\n1.0.9\tstable\n0.11.0\tbeta\n' +
      deploymentProtocolFloor +
      '\tpreview\n',
  );

  const version = '0.11.0';
  const name = deploymentName(version);
  const digest = 'sha256:' + 'b'.repeat(64);
  const candidate = `ghcr.io/${project}@${digest}`;
  const commit = 'a'.repeat(40);
  // Archive only the operational files, using the same relative paths as a release.
  const archive = join(temp, name);
  const paths = stageDeployment((file) => readFileSync(file, 'utf8'), temp, {
    repository: `ghcr.io/${project}`,
    version,
  });
  writeFileSync(
    join(temp, 'deploy/release.json'),
    JSON.stringify({ version, commit, image: candidate }),
  );
  const releaseTemplate = readFileSync(join(temp, '.env.example'), 'utf8');
  const selected = `ghcr.io/${project}:${version}`;
  assert.equal(
    releaseTemplate,
    readFileSync('deploy/go-production/.env.example', 'utf8')
      .replace(
        'MP_CRM_IMAGE_REPOSITORY=',
        'MP_CRM_IMAGE_REPOSITORY=ghcr.io/' + project,
      )
      .replace('MP_CRM_IMAGE_TAG=', 'MP_CRM_IMAGE_TAG=' + version),
  );
  const packageWithTemplate = (template) => {
    writeFileSync(join(temp, '.env.example'), template);
    execFileSync('tar', [
      '-czf',
      archive,
      '-C',
      temp,
      ...paths,
      'deploy/release.json',
    ]);
    const checksum = sha256(readFileSync(archive));
    writeFileSync(
      join(temp, name + '.sha256'),
      checksum.slice(7) + '  ' + name + '\n',
    );
    writeFileSync(
      join(temp, 'release-artifact.json'),
      JSON.stringify({
        version,
        commit,
        digest,
        candidate,
        deployment: { name, checksum },
      }),
    );
  };
  packageWithTemplate(releaseTemplate);
  const files = [name, name + '.sha256', 'release-artifact.json'];
  const tag = {
    ...releases(version),
    assets: files.map((name) => ({
      name,
      digest: sha256(readFileSync(join(temp, name))),
    })),
  };
  writeFileSync(join(temp, 'tag.json'), JSON.stringify(tag));
  const destination = join(temp, 'extracted');
  const result = command('fetch', version, destination);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), candidate);
  // Reuse the verified bytes only. Each route must unpack its own project
  // and compare the embedded identity with the independently resolved tag.
  const projects = new Set();
  const beforePull = new Error('stop before pulling the image');
  const run = (program, args) => {
    if (program === 'docker') {
      assert.deepEqual(args, ['pull', candidate]);
      throw beforePull;
    }
    assert.equal(program, 'python3');
    assert.deepEqual(args.slice(0, -1), [
      '-I',
      'deploy/release.py',
      'unpack',
      version,
      temp,
    ]);
    projects.add(args.at(-1));
    return execFileSync(program, args, { encoding: 'utf8' });
  };
  const verify = (sourceCommit) =>
    verifyComposeTransition(
      run,
      { version, image: candidate, commit: sourceCommit },
      {},
      {},
      temp,
    );
  await assert.rejects(verify(commit), beforePull);
  await assert.rejects(verify(commit), beforePull);
  await assert.rejects(verify('f'.repeat(40)), {
    code: 'ERR_ASSERTION',
    operator: 'deepStrictEqual',
  });
  assert.equal(projects.size, 3);
  for (const directory of projects) assert.ok(!existsSync(directory));
  // The PostgreSQL entrypoint switches to its own uid before running the SQL.
  for (const root of [temp, destination]) {
    const sql = join(root, 'deploy/go-dev/10-crm-owner.sql');
    assert.ok(
      statSync(sql).mode & 0o004,
      'PostgreSQL must be able to read the mounted initializer',
    );
  }
  const settings = {
    COMPOSE_PROJECT_NAME: 'mpcrm-archive-test',
    MP_CRM_IMAGE_REPOSITORY: 'ghcr.io/' + project,
    MP_CRM_IMAGE_TAG: version,
    DB_NAME: 'mpcrm',
    DB_USER: 'mpcrm',
    DB_PASSWORD: 'db-test',
    REDIS_PASSWORD: 'redis-test',
    MP_CRM_HOST: 'localhost',
    HTTP_PORT: '3300',
    HTTP_TRUSTED_ORIGIN: 'http://localhost:3300',
  };
  writeFileSync(
    join(destination, '.env'),
    Object.entries(settings)
      .map(([k, v]) => k + '=' + v + '\n')
      .join(''),
    { mode: 0o600 },
  );
  const config = JSON.parse(
    execFileSync('docker', ['compose', 'config', '--format', 'json'], {
      cwd: destination,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    }),
  );
  assert.deepEqual(Object.keys(config.services).sort(), [
    'db',
    'install',
    'prepare',
    'proxy',
    'redis',
    'server',
  ]);
  const { proxy, server, install, prepare, db, redis } = config.services;
  assert.equal(prepare.image, selected);
  assert.equal(prepare.restart, 'no');
  assert.equal(prepare.network_mode, 'none');
  for (const service of [db, redis, server])
    assert.equal(
      service.depends_on.prepare.condition,
      'service_completed_successfully',
    );
  assert.deepEqual(Object.keys(config.volumes ?? {}), []);
  const data = join(destination, 'data');
  for (const [service, part, target] of [
    [prepare, '', '/data'],
    [db, 'postgres', '/var/lib/postgresql'],
    [redis, 'redis', '/data'],
    [server, 'state', '/var/lib/mpcrm'],
    [server, 'storage', '/var/lib/mpcrm/mpcrm/storage-data'],
    [server, 'control', '/run/mpcrm'],
  ]) {
    const mount = service.volumes.find((v) => v.target === target);
    assert.equal(mount.type, 'bind');
    assert.equal(mount.source, join(data, part));
  }
  assert.equal(install.image, selected);
  assert.equal(install.restart, 'no');
  assert.equal(install.network_mode, 'none');
  for (const service of ['db', 'redis']) {
    assert.equal(server.depends_on[service].condition, 'service_healthy');
    assert.equal(server.depends_on[service].required, false);
  }
  assert.equal(install.depends_on.server.condition, 'service_started');
  assert.equal(
    proxy.depends_on.install.condition,
    'service_completed_successfully',
  );
  assert.equal(install.volumes.length, 1);
  assert.equal(install.volumes[0].target, '/run/mpcrm');
  assert.equal(install.volumes[0].read_only, true);
  assert.equal(
    install.volumes[0].source,
    server.volumes.find((v) => v.target === '/run/mpcrm').source,
  );
  assert.equal(proxy.image, selected);
  assert.equal(server.image, selected);
  assert.equal(
    server.environment.HTTP_TRUSTED_ORIGIN,
    settings.HTTP_TRUSTED_ORIGIN,
  );
  assert.equal(proxy.ports[0].host_ip, '127.0.0.1');
  assert.equal(proxy.ports[0].published, settings.HTTP_PORT);
  for (const [service, spec] of Object.entries(config.services)) {
    assert.equal(spec.build, undefined);
    if (service !== 'proxy') assert.equal(spec.ports, undefined);
    for (const mount of spec.volumes ?? []) {
      assert.equal(mount.type, 'bind');
      assert.ok(mount.source.startsWith(destination + '/'));
      if (mount.source !== data && !mount.source.startsWith(data + '/'))
        assert.ok(statSync(mount.source).isFile());
    }
  }
  assert.equal(
    readFileSync(join(destination, '.env.example'), 'utf8'),
    releaseTemplate,
  );
  assert.deepEqual(
    JSON.parse(readFileSync(join(destination, 'deploy/release.json'))),
    {
      version,
      commit,
      image: candidate,
    },
  );
  assert.match(
    command('unpack', version, temp, destination).stderr,
    /empty directory/,
  );
  writeFileSync(archive, 'corrupted');
  assert.match(
    command('fetch', version, destination).stderr,
    /asset digest mismatch/,
  );
  assert.match(
    command('unpack', version, temp, destination).stderr,
    /checksum mismatch/,
  );
  assert.match(
    command('unpack', '2.0.0', temp, destination).stderr,
    /evidence does not match/,
  );

  const compose = join(temp, 'compose.yaml');
  const original = readFileSync(compose, 'utf8');
  writeFileSync(
    compose,
    original.replace(
      '${MP_CRM_IMAGE_REPOSITORY}:${MP_CRM_IMAGE_TAG}',
      'mp-crm:latest',
    ),
  );
  packageWithTemplate(releaseTemplate);
  assert.match(
    command('unpack', version, temp, join(temp, 'invalid')).stderr,
    /verified image/,
  );
  writeFileSync(compose, original);
  for (const invalidTemplate of [
    releaseTemplate.replace(
      'MP_CRM_IMAGE_TAG=' + version,
      'MP_CRM_IMAGE_TAG=latest',
    ),
    releaseTemplate.replace('ghcr.io/' + project, 'example.org/other'),
    releaseTemplate + 'MP_CRM_IMAGE=\n',
    releaseTemplate.replace('DB_PASSWORD=', 'DB_PASSWORD=filled'),
    'MP_CRM_IMAGE=mp-crm:latest\n',
  ]) {
    packageWithTemplate(invalidTemplate);
    const invalid = command('unpack', version, temp, join(temp, 'invalid'));
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /Production template/);
  }
});
