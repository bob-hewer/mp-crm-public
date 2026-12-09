import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { loopbackPort } from './loopback-port.mjs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clearFixtureDeploymentState,
  proveTransition,
} from './deployment-transition-proof.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const image = process.argv[2];
const route =
  process.argv[3] === '--transition-route' ? JSON.parse(process.argv[4]) : null;
const withoutObjectChanges = process.env.MP_CRM_VERIFY_S3_CONFIGURATION === '1';
let interruptNextUpgrade =
  process.env.MP_CRM_VERIFY_TRANSITION_INTERRUPTION === '1';
assert.ok(
  image &&
    (process.argv.length === 3 ||
      (process.argv.length === 5 &&
        route?.length >= 1 &&
        route?.length <= 3 &&
        route[0]?.image === image)),
  'Usage: node scripts/ci/restore-drill.mjs <runtime-image> [--transition-route <JSON>]',
);
const project = `restoreqa-${randomUUID().slice(0, 8)}`;
const recovery = `${project}-recovered`;
const port = await loopbackPort();
const origin = `http://127.0.0.1:${port}`;
const password = randomUUID() + randomUUID();
const blob = Buffer.from(
  'Restore QA: attachment bytes, references and identifiers.\n',
);
const base = mkdtempSync(resolve(tmpdir(), 'restoreqa-'));
const directoryFor = (name) => resolve(base, name);
const envFile = resolve(directoryFor(project), '.env');
const snapshot = resolve(base, 'snapshot');
let activeProject = project;
let configured = false;

function run(executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    ...options,
  });
  assert.ifError(result.error);
  assert.equal(
    result.status,
    0,
    `${executable} ${args[0]} failed: ${(result.stderr || result.stdout || '').slice(-5000)}`,
  );
  return result.stdout;
}
const docker = (...args) => run('docker', args);
const composeArgs = (...args) => [
  'compose',
  '--project-name',
  activeProject,
  '--env-file',
  envFile,
  '-f',
  resolve(directoryFor(activeProject), 'compose.yaml'),
  ...args,
];
const compose = (...args) => docker(...composeArgs(...args));
const cliArgs = (name, command, ...args) => [
  resolve(directoryFor(name), 'deploy/crm.sh'),
  '--env-file',
  envFile,
  '--project-name',
  name,
  command,
  ...args,
];
function crm(name, command, ...args) {
  return run('bash', cliArgs(name, command, ...args));
}
function expectFailure(name, command, ...args) {
  const result = spawnSync('bash', cliArgs(name, command, ...args), {
    cwd: root,
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0, 'Unsafe snapshot operation must fail');
  return result.stderr + result.stdout;
}
function completed(child) {
  let output = '';
  child.stdout.on('data', (data) => {
    output += data;
  });
  child.stderr.on('data', (data) => {
    output += data;
  });
  return new Promise((done, reject) => {
    child.once('error', reject);
    child.once('close', (status) => done({ status, output }));
  });
}
async function backupWithContention() {
  const lock = openSync(
    resolve(directoryFor(project), '.runtime', `compose-${project}.lock`),
    'w',
  );
  let operationDone;
  try {
    // The parent retains the open file description after flock exits.
    run('flock', ['-x', '-w', '120', '3'], {
      stdio: ['ignore', 'pipe', 'pipe', lock],
    });
    const operation = spawn('bash', cliArgs(project, 'backup', snapshot), {
      cwd: root,
    });
    operationDone = completed(operation);
    await new Promise((done) => setTimeout(done, 1000));
    assert.equal(
      operation.exitCode,
      null,
      'Backup must wait for the deployment lock',
    );
    assert.equal(
      docker(
        'inspect',
        '--format',
        '{{.State.Running}}',
        compose('ps', '-q', 'app').trim(),
      ).trim(),
      'true',
      'Backup cannot stop writers while another operation owns the lock',
    );
  } finally {
    closeSync(lock);
    if (operationDone) {
      const outcome = await operationDone;
      assert.equal(outcome.status, 0, outcome.output);
    }
  }
}
async function request(
  path,
  { method = 'GET', body, headers = {}, status = 200 } = {},
) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      Origin: origin,
      'Content-Type': 'application/json',
      Connection: 'close',
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  assert.equal(
    response.status,
    status,
    `${method} ${path}: ${text.slice(0, 2000)}`,
  );
  return text ? JSON.parse(text) : undefined;
}
async function login(
  email = 'admin@restoreqa.example.org',
  currentPassword = password,
) {
  const response = await fetch(origin + '/api/auth/login', {
    method: 'POST',
    headers: {
      Origin: origin,
      'Content-Type': 'application/json',
      Connection: 'close',
    },
    body: JSON.stringify({ email, password: currentPassword }),
    signal: AbortSignal.timeout(30_000),
  });
  assert.equal(
    response.status,
    200,
    `Restored login ${email}: ${await response.clone().text()}`,
  );
  const session = await response.json();
  return {
    user: session.user,
    headers: {
      Cookie: response.headers
        .getSetCookie()
        .map((value) => value.split(';')[0])
        .join('; '),
      'X-CSRF-Token': session.csrfToken,
    },
  };
}
async function waitFor(label, read, accepted, attempts = 60) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const value = await read();
    if (accepted(value)) return value;
    await new Promise((done) => setTimeout(done, 500));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

async function interruptUpgrade(settings, targetVersion) {
  const query = (input) =>
    run(
      'docker',
      composeArgs(
        'exec',
        '-T',
        'db',
        'psql',
        '-X',
        '-qAt',
        '-v',
        'ON_ERROR_STOP=1',
        '-U',
        settings.DB_USER,
        '-d',
        settings.DB_NAME,
      ),
      { input, timeout: 15_000 },
    ).trim();
  const marker = 1721839151;
  const paused = `FROM pg_locks WHERE locktype='advisory' AND classid=0 AND objid=${marker} AND objsubid=1 AND granted`;
  const source = query(
    'SELECT version FROM mp_deployment_state WHERE singleton;',
  );
  const receipts =
    'SELECT string_agg(version, chr(10) ORDER BY version) FROM mp_deployment_contract;';
  const existingReceipts = query(receipts);
  query(`
    CREATE FUNCTION mp_crm_deployment.ci_pause_transition() RETURNS trigger
    LANGUAGE plpgsql AS $$ BEGIN
      PERFORM pg_advisory_xact_lock(${marker}::bigint);
      PERFORM pg_sleep(120);
      RETURN NEW;
    END; $$;
    CREATE TRIGGER ci_pause_transition BEFORE UPDATE OF phase ON mp_crm_deployment.operation
    FOR EACH ROW WHEN (OLD.phase = 'prepared' AND NEW.phase = 'schema_committed')
    EXECUTE FUNCTION mp_crm_deployment.ci_pause_transition();
  `);
  const first = spawn('docker', composeArgs('up', '-d'), {
    cwd: root,
    timeout: 150_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const outcome = completed(first).then(
    (result) => ({ result }),
    (error) => ({ error }),
  );
  try {
    // The trigger plays no part in journaling. Its transaction lock proves
    // the real installer reached the last phase update of its SQL transaction.
    await waitFor(
      'install paused before commit',
      async () => {
        if (first.exitCode !== null || first.signalCode !== null) {
          const { result, error } = await outcome;
          throw (
            error ??
            new Error(`Compose quit before the barrier: ${result.output}`)
          );
        }
        return query(`SELECT pid ${paused};`);
      },
      (pid) => /^\d+$/.test(pid),
      180,
    );
    const installer = compose('ps', '-q', 'install').trim();
    assert.match(installer, /^[a-f0-9]{12,64}$/);
    assert.equal(
      docker(
        'inspect',
        '--format',
        '{{index .Config.Labels "com.docker.compose.project"}}',
        installer,
      ).trim(),
      project,
    );
    assert.equal(
      compose(
        'ps',
        '--services',
        '--filter',
        'status=running',
        'app',
        'worker',
      ).trim(),
      '',
      'Compose keeps app and worker stopped while install owns the transition',
    );
    const competing = spawnSync(
      'docker',
      composeArgs('run', '--rm', '--no-deps', '-T', 'install'),
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    assert.ifError(competing.error);
    assert.notEqual(
      competing.status,
      0,
      'Concurrent actual installer must be rejected',
    );
    assert.match(
      competing.stdout + competing.stderr,
      /Another installation owns the database transition/,
    );
    docker('kill', '--signal', 'KILL', installer);
    // The injected sleep may prevent PostgreSQL noticing the dead client
    // promptly. Cancel only the SQL session holding this fixture-only lock.
    query(`SELECT pg_terminate_backend(pid, 5000) ${paused};`);
    const { result, error } = await outcome;
    assert.ifError(error);
    assert.notEqual(
      result.status,
      0,
      'Interrupted install must fail this Compose up',
    );
    assert.equal(
      compose(
        'ps',
        '--services',
        '--filter',
        'status=running',
        'app',
        'worker',
      ).trim(),
      '',
      'A failed install must leave both runtime services stopped',
    );
    assert.equal(
      query('SELECT version FROM mp_deployment_state WHERE singleton;'),
      source,
    );
    assert.equal(
      query(receipts),
      existingReceipts,
      'Interrupted SQL may not stamp new receipts',
    );
    assert.equal(
      query(
        "SELECT phase || '|' || source || '|' || target FROM mp_crm_deployment.operation WHERE singleton;",
      ),
      `prepared|${source}|${targetVersion}`,
    );
  } finally {
    if (first.exitCode === null && first.signalCode === null) first.kill();
    query(`
      SET lock_timeout = '5s';
      SELECT pg_terminate_backend(pid, 5000) ${paused};
      DROP TRIGGER ci_pause_transition ON mp_crm_deployment.operation;
      DROP FUNCTION mp_crm_deployment.ci_pause_transition();
    `);
    await outcome;
  }
}
function fileManifest() {
  return JSON.parse(
    compose(
      'exec',
      '-T',
      'app',
      'python',
      '-c',
      "import hashlib,json; from pathlib import Path; print(json.dumps({str(p.relative_to(Path('/data'))):hashlib.sha256(p.read_bytes()).hexdigest() for root in ('configuration','files') for p in sorted(Path('/data',root).rglob('*')) if p.is_file()},sort_keys=True))",
    ),
  );
}
async function binding(path, identity, headers) {
  const current = await request(path, { headers });
  return request(`${path}/${identity}`, {
    method: 'PUT',
    headers,
    body: { expectedPolicyRevision: current.policyRevision, enabled: true },
  });
}
console.info(
  `Restore drill: ${project} and ${recovery}, loopback port ${port}.`,
);
async function exercise() {
  for (const name of route ? [project] : [project, recovery]) {
    const directory = directoryFor(name);
    mkdirSync(directory);
    copyFileSync(
      resolve(root, 'compose.yaml'),
      resolve(directory, 'compose.yaml'),
    );
    if (!route) {
      mkdirSync(resolve(directory, 'deploy'));
      for (const file of ['crm.sh', 'storage_snapshot.py'])
        copyFileSync(
          resolve(root, 'deploy', file),
          resolve(directory, 'deploy', file),
        );
    }
  }
  const settings = {
    COMPOSE_PROJECT_NAME: project,
    MP_CRM_IMAGE_REF: image,
    MP_CRM_ENV: 'development',
    ...(route && { MP_CRM_FUTURE_OPTION: 'unused-after-rollback' }),
    DB_HOST: 'db',
    DB_PORT: '5432',
    DB_NAME: 'restoreqa',
    DB_USER: 'restoreqa',
    DB_PASSWORD: 'disposable_only',
    MP_CRM_URL: origin,
    MP_CRM_AUTH_COOKIE_NAME: `mp_crm_${project.slice(-8)}`,
    MP_CRM_CACHE_NAMESPACE: project,
    WEB_HOST: '127.0.0.1',
    WEB_PORT: String(port),
    ...(withoutObjectChanges && {
      S3_ENDPOINT: 'http://127.0.0.1:9',
      S3_BUCKET: 'restoreqa',
      S3_ACCESS_KEY: 'disposable-access',
      S3_SECRET_KEY: 'disposable-secret',
    }),
  };
  function selectImage(reference) {
    writeFileSync(
      envFile,
      Object.entries({ ...settings, MP_CRM_IMAGE_REF: reference })
        .map(([key, value]) => `${key}=${value}\n`)
        .join(''),
      { mode: 0o600 },
    );
  }
  async function deploy({ image: reference, version, commit }, fresh = false) {
    selectImage(reference);
    if (reference.includes('@sha256:')) compose('pull');
    if (!fresh && interruptNextUpgrade) {
      interruptNextUpgrade = false;
      await interruptUpgrade(settings, version);
    }
    compose('up', '-d');
    const [expected] = JSON.parse(docker('image', 'inspect', reference));
    if (reference.includes('@sha256:')) {
      const labels = expected.Config.Labels;
      assert.ok(
        expected.RepoDigests.includes(reference),
        'Pulled image must match the immutable reference',
      );
      assert.equal(labels['org.opencontainers.image.version'], version);
      if (commit)
        assert.equal(labels['org.opencontainers.image.revision'], commit);
    }
    await waitFor(
      'selected release readiness',
      async () => {
        try {
          return (
            await fetch(origin + '/api/health/ready', {
              signal: AbortSignal.timeout(1000),
            })
          ).ok;
        } catch {
          return false;
        }
      },
      Boolean,
    );
    if (!fresh) {
      const { headers } = await login();
      assert.equal(
        (await request('/api/openapi.json', { headers })).info.version,
        version,
      );
    }
    for (const service of ['app', 'install', 'web', 'worker']) {
      const container = compose('ps', '-a', '-q', service).trim();
      assert.ok(container, `${service} container must exist`);
      assert.equal(
        docker('inspect', '--format', '{{.Image}}', container).trim(),
        expected.Id,
        `${service} must run selected image`,
      );
    }
  }
  selectImage(image);
  configured = true;
  if (route) await deploy(route[0], true);
  else crm(project, 'start');
  const imageRevision = docker(
    'image',
    'inspect',
    '--format',
    '{{ index .Config.Labels "org.opencontainers.image.revision" }}',
    image,
  ).trim();
  if (process.env.GITHUB_SHA && image.includes('@sha256:') && !route)
    assert.equal(imageRevision, process.env.GITHUB_SHA);
  await request('/api/auth/setup', {
    method: 'POST',
    status: 204,
    body: {
      email: 'admin@restoreqa.example.org',
      displayName: 'Restore QA administrator',
      password,
    },
  });
  let admin = await login();
  let headers = admin.headers;
  if (route) {
    assert.equal(
      (await request('/api/openapi.json', { headers })).info.version,
      route[0].version,
    );
    assert.deepEqual(await request('/api/auth/setup'), { pending: false });
    assert.ok(
      existsSync(resolve(directoryFor(project), 'deploy')),
      'Compose creates the deployment directory',
    );
    compose(
      'run',
      '--rm',
      '--no-deps',
      '-T',
      'install',
      'python',
      '-c',
      'from pathlib import Path; path = Path("/data/deploy/.qualification-write"); path.write_text("verified"); path.unlink()',
    );
    if (route.length === 1) return;
    if (withoutObjectChanges) {
      for (const release of route.slice(1)) await deploy(release);
      assert.deepEqual(await request('/api/auth/setup'), { pending: false });
      return;
    }
  }
  const exported = await request('/api/admin/configuration/export', {
    headers,
  });
  const bundle = exported.bundle;
  bundle.entities.push(
    {
      formatVersion: 2,
      key: 'RestoreProject',
      titleField: 'name',
      fields: {
        name: { type: 'short_text', required: true },
        items: { type: 'relation_many' },
      },
    },
    {
      formatVersion: 2,
      key: 'RestoreItem',
      titleField: 'name',
      feedEnabled: true,
      fields: {
        name: { type: 'short_text', required: true, showInFeed: true },
        files: { type: 'attachments', showInFeed: true },
        project: { type: 'relation' },
        status: {
          type: 'enum',
          config: { options: ['todo', 'done'] },
          defaultValue: 'todo',
        },
      },
      relations: {
        project: {
          kind: 'many_to_one',
          sourceField: 'project',
          target: 'RestoreProject',
          targetField: 'items',
        },
      },
      ui: {
        icon: 'archive',
        recordViews: {
          table: { enabled: true },
          kanban: {
            enabled: true,
            statusField: 'status',
            createInOptions: ['todo'],
          },
        },
      },
    },
  );
  bundle.layouts.push(
    {
      formatVersion: 4,
      entity: 'RestoreItem',
      kind: 'detail',
      left: ['name', 'status', 'files', 'project'],
      startTab: 'notes',
      tabs: [{ id: 'notes', widgets: [] }],
    },
    {
      formatVersion: 2,
      entity: 'RestoreItem',
      kind: 'list',
      blocks: [
        {
          key: 'main',
          title: 'Restored table',
          rows: [
            {
              key: 'mainRow',
              columns: [
                { key: 'mainColumn', fields: ['name', 'status', 'project'] },
              ],
            },
          ],
        },
      ],
    },
  );
  bundle.navigation = [
    ...(bundle.navigation ?? []),
    {
      id: randomUUID(),
      parentId: null,
      kind: 'object',
      label: 'Restore items',
      objectKey: 'RestoreItem',
    },
  ];
  const plan = await request('/api/admin/configuration/plan', {
    method: 'POST',
    headers,
    body: { bundle },
  });
  await request('/api/admin/configuration/publish', {
    method: 'POST',
    headers,
    body: {
      bundle,
      expectedRevision: plan.baseRevision,
      expectedSourceDigest: plan.sourceDigest,
    },
  });
  const parentMeta = await request('/api/metadata/objects/RestoreProject', {
    headers,
  });
  const meta = await request('/api/metadata/objects/RestoreItem', { headers });
  const parent = await request('/api/records/RestoreProject', {
    method: 'POST',
    headers,
    status: 201,
    body: {
      modelRevision: parentMeta.modelRevision,
      values: { name: 'Persistent parent' },
    },
  });
  let item = await request('/api/records/RestoreItem', {
    method: 'POST',
    headers,
    status: 201,
    body: {
      modelRevision: meta.modelRevision,
      values: { name: 'Persistent item' },
    },
  });
  await request('/api/relations/RestoreItem/project/set', {
    method: 'POST',
    headers,
    body: {
      anchor: { objectKey: 'RestoreItem', recordId: item.id },
      target: { objectKey: 'RestoreProject', recordId: parent.id },
      expectedVersion: item.version,
      modelRevision: item.modelRevision,
    },
  });
  const attachment = await request(
    '/api/collaboration/RestoreItem/attachments',
    {
      method: 'POST',
      headers,
      body: {
        recordId: item.id,
        fieldKey: 'files',
        filename: 'restore-proof.txt',
        content: blob.toString('base64'),
      },
    },
  );
  item = await request(`/api/records/RestoreItem/${item.id}`, { headers });
  item = await request(`/api/records/RestoreItem/${item.id}`, {
    method: 'PATCH',
    headers,
    body: {
      expectedVersion: item.version,
      modelRevision: item.modelRevision,
      values: { files: [attachment.id] },
    },
  });
  const role = await request('/api/iam/roles', {
    method: 'POST',
    headers,
    status: 201,
    body: { values: { name: 'Restored reader' } },
  });
  const policyPath = `/api/iam/roles/${role.id}/permissions`;
  const policy = await request(policyPath, { headers });
  await request(policyPath, {
    method: 'PUT',
    headers,
    body: {
      expectedPolicyRevision: policy.policyRevision,
      // The restore member enters CRM and answers only its own projected Tasks.
      // Keep this exact payload covered by the PostgreSQL HTTP regression.
      permissions: JSON.parse(
        readFileSync(
          new URL(
            './fixtures/restore-reader-permissions.json',
            import.meta.url,
          ),
          'utf8',
        ),
      ),
    },
  });
  const group = await request('/api/iam/groups', {
    method: 'POST',
    headers,
    status: 201,
    body: { values: { name: 'Restored team' } },
  });
  const invitation = await request('/api/iam/invitations', {
    method: 'POST',
    headers,
    status: 201,
    body: {
      email: 'member@restoreqa.example.org',
      values: { displayName: 'Restored member' },
    },
  });
  const token = new URLSearchParams(new URL(invitation.url).hash.slice(1)).get(
    'token',
  );
  await request('/api/auth/invitations/accept', {
    method: 'POST',
    status: 204,
    body: {
      token,
      expectedVersion: invitation.user.version,
      values: { displayName: 'Restored member', username: 'restoreqa_member' },
      password,
      passwordConfirmation: password,
    },
  });
  const member = invitation.user;
  await binding(`/api/iam/groups/${group.id}/members`, member.id, headers);
  await binding(`/api/iam/groups/${group.id}/roles`, role.id, headers);
  const pending = await request('/api/iam/invitations', {
    method: 'POST',
    headers,
    status: 201,
    body: {
      email: 'pending@restoreqa.example.org',
      values: { displayName: 'Pending secret proof' },
    },
  });
  const preferenceState = await request('/api/ui/preferences', { headers });
  await request('/api/ui/preferences', {
    method: 'PUT',
    headers,
    body: {
      expectedVersion: preferenceState.version,
      values: { timeZone: 'Europe/Berlin' },
    },
  });
  const workflowId = randomUUID();
  await request(`/api/workflows/${workflowId}`, {
    method: 'POST',
    headers,
    body: {
      expected_revision: 0,
      name: 'Restored human decision',
      draft: {
        name: 'Restored human decision',
        trigger: { kind: 'action' },
        graph: {
          nodes: [
            { id: 'start', kind: 'trigger', label: 'Start' },
            {
              id: 'human',
              kind: 'approval',
              label: 'Decision',
              config: {
                title: 'Restore approval',
                assigneeId: member.id,
                fields: [],
              },
            },
            {
              id: 'end',
              kind: 'end',
              label: 'End',
              config: { result: { $ref: 'steps.human' } },
            },
          ],
          edges: [
            { source: 'start', target: 'human' },
            { source: 'human', target: 'end' },
          ],
        },
      },
    },
  });
  const publication = await request(`/api/workflows/${workflowId}/publish`, {
    method: 'POST',
    headers,
    body: { expected_revision: 1 },
  });
  const execution = await request(`/api/workflows/${workflowId}/invoke`, {
    method: 'POST',
    headers,
    body: { idempotencyKey: 'restoreqa-waiting', inputs: {} },
  });
  const runPath = `/api/workflow-runs/${execution.id}`;
  const waiting = await waitFor(
    'waiting human workflow',
    () => request(runPath, { headers }),
    (value) => value.status === 'waiting',
  );
  const memberBefore = await login('member@restoreqa.example.org');
  const inbox = await request('/api/workflow-tasks', {
    headers: memberBefore.headers,
  });
  assert.equal(inbox.items.length, 1);
  const task = inbox.items[0];
  const baselines = new Map();
  for (const path of [
    `/api/records/RestoreItem/${item.id}`,
    `/api/records/RestoreProject/${parent.id}`,
    '/api/admin/configuration/export',
    '/api/metadata/objects/RestoreItem',
    '/api/layouts/RestoreItem/detail',
    '/api/layouts/RestoreItem/list',
    '/api/ui/navigation',
    '/api/ui/preferences',
    `/api/iam/users/${member.id}`,
    `/api/iam/roles/${role.id}`,
    policyPath,
    `/api/iam/groups/${group.id}`,
    `/api/iam/groups/${group.id}/members`,
    `/api/iam/groups/${group.id}/roles`,
    `/api/workflows/${workflowId}`,
    runPath,
    `/api/collaboration/RestoreItem/${item.id}/attachments`,
  ])
    baselines.set(path, await request(path, { headers }));
  const sourceFiles = fileManifest();
  assert.ok(
    Object.keys(sourceFiles).some((path) => path.startsWith('files/')),
    'Fixture creates actual blob bytes',
  );
  assert.ok(
    Object.keys(sourceFiles).some((path) => path.startsWith('files/.secrets/')),
    'Fixture creates actual encrypted-link secrets',
  );
  if (route) {
    const doomed = await request('/api/records/RestoreItem', {
      method: 'POST',
      headers,
      status: 201,
      body: {
        modelRevision: item.modelRevision,
        values: { name: 'Delete this item after upgrading' },
      },
    });
    await proveTransition({
      route,
      deploy,
      request,
      login,
      fileManifest,
      item,
      member,
      attachment,
      doomed,
      password,
    });
    return;
  }
  const sourceEnv = readFileSync(envFile, 'utf8');
  writeFileSync(
    envFile,
    sourceEnv + 'MP_CRM_S3_BUCKET=external-restoreqa-fixture\n',
  );
  try {
    assert.match(
      expectFailure(project, 'backup', resolve(base, 'external-snapshot')),
      /Provide --storage-hook for a coordinated S3 snapshot/,
    );
    assert.equal(
      docker(
        'inspect',
        '--format',
        '{{.State.Running}}',
        compose('ps', '-q', 'app').trim(),
      ).trim(),
      'true',
    );
  } finally {
    writeFileSync(envFile, sourceEnv);
  }
  await backupWithContention();
  crm(project, 'verify', snapshot);
  assert.match(
    expectFailure(project, 'restore', snapshot),
    /new Compose project/,
  );
  const dumpPath = resolve(snapshot, 'database.dump');
  const dump = readFileSync(dumpPath);
  writeFileSync(dumpPath, Buffer.concat([dump, Buffer.from('corrupted')]));
  try {
    assert.match(
      expectFailure(recovery, 'restore', snapshot),
      /Backup checksum mismatch/,
    );
  } finally {
    writeFileSync(dumpPath, dump);
  }
  crm(project, 'verify', snapshot);
  const oldDatabase = compose('ps', '-a', '-q', 'db').trim();
  assert.ok(oldDatabase);
  assert.equal(
    readFileSync(resolve(snapshot, 'settings.env'), 'utf8'),
    sourceEnv,
  );
  activeProject = recovery;
  crm(recovery, 'restore', snapshot);
  assert.notEqual(
    compose('ps', '-a', '-q', 'db').trim(),
    oldDatabase,
    'Restoring into a distinct PostgreSQL instance',
  );
  const restoredApp = compose('ps', '-q', 'app').trim();
  assert.equal(
    docker('inspect', '--format', '{{.Image}}', restoredApp).trim(),
    docker('image', 'inspect', '--format', '{{.Id}}', image).trim(),
    'Saved immutable app image restored',
  );
  admin = await login();
  headers = admin.headers;
  assert.equal(admin.user.id, (await request('/api/auth/me', { headers })).id);
  for (const [path, expected] of baselines) {
    const actual = await request(path, { headers });
    assert.deepEqual(
      actual,
      expected,
      `Authoritative resource preserved: ${path}`,
    );
  }
  assert.deepEqual(
    fileManifest(),
    sourceFiles,
    'All configuration, private keys and blob bytes preserved',
  );
  const downloaded = await request(
    `/api/collaboration/RestoreItem/attachments/${attachment.id}`,
    { headers },
  );
  assert.equal(downloaded.id, attachment.id);
  assert.equal(downloaded.content, blob.toString('base64'));
  const linked = await request('/api/relations/RestoreItem/project/query', {
    method: 'POST',
    headers,
    body: { anchor: { objectKey: 'RestoreItem', recordId: item.id } },
  });
  assert.deepEqual(
    linked.items.map((record) => record.id),
    [parent.id],
  );
  const restoredMember = await login('member@restoreqa.example.org');
  assert.equal(
    restoredMember.user.id,
    member.id,
    'Persistent user identity retained',
  );
  assert.equal(
    (
      await request(`/api/records/RestoreItem/${item.id}`, {
        headers: restoredMember.headers,
      })
    ).id,
    item.id,
    'Group-derived permissions restored',
  );
  const restoredInbox = await request('/api/workflow-tasks', {
    headers: restoredMember.headers,
  });
  assert.deepEqual(
    restoredInbox,
    inbox,
    'Waiting task identity and state preserved',
  );
  await request(`/api/workflow-tasks/${task.id}/resolve`, {
    method: 'POST',
    headers: restoredMember.headers,
    body: { response: { approved: true } },
  });
  const completed = await waitFor(
    'restored human workflow resumes',
    () => request(runPath, { headers }),
    (value) => value.status === 'succeeded',
  );
  assert.equal(completed.versionId, publication.publishedVersionId);
  assert.equal(waiting.versionId, publication.publishedVersionId);
  assert.deepEqual(completed.result, { approved: true, comment: '' });
  const after = await request(`/api/records/RestoreItem/${item.id}`, {
    method: 'PATCH',
    headers,
    body: {
      expectedVersion: item.version,
      modelRevision: item.modelRevision,
      values: { name: 'Changed after restore' },
    },
  });
  assert.equal(after.version, item.version + 1);
  assert.equal(after.values.name, 'Changed after restore');
  assert.deepEqual(after.values.files, [attachment.id]);
  // Proves the restored .secrets key can still decrypt a persistent one-use link.
  const pendingRead = await request(
    `/api/iam/users/${pending.user.id}/invitation`,
    { headers },
  );
  assert.equal(
    pendingRead.url,
    pending.url,
    'Encrypted pending invitation restored',
  );
  const evidence = {
    date: new Date().toISOString(),
    image,
    imageRevision,
    imageId: docker('image', 'inspect', '--format', '{{.Id}}', image).trim(),
    project,
    recovery,
    revision: process.env.GITHUB_SHA ?? null,
    checks: [
      'snapshot checksums and corrupt snapshot rejection',
      'source project recovery rejected',
      'external object storage gap rejected before stopping writers',
      'shared deployment lock contention preserves running writers',
      'fresh PostgreSQL and application volumes',
      'saved environment and exact source image',
      'custom objects/fields/relations',
      'layouts/views/navigation/preferences',
      'identities/roles/groups/group-derived ACL',
      'configuration source and private keys',
      'attachment bytes and references',
      'published workflow IDs/revisions and waiting human task',
      'authenticated read',
      'post-restore record mutation',
      'post-restore workflow resume',
      'pending invitation decrypt',
    ],
    configurationFiles: Object.keys(sourceFiles).filter((path) =>
      path.startsWith('configuration/'),
    ).length,
    attachmentFiles: Object.keys(sourceFiles).filter((path) =>
      path.startsWith('files/'),
    ).length,
    workflowVersionId: publication.publishedVersionId,
    status: 'passed',
  };
  const output = resolve(root, '.runtime', project);
  mkdirSync(output, { recursive: true });
  writeFileSync(
    resolve(output, 'result.json'),
    JSON.stringify(evidence, null, 2) + '\n',
  );
  console.info(
    `Authoritative restore drill passed; evidence: ${output}/result.json`,
  );
}

try {
  await exercise();
} catch (error) {
  try {
    let logs = compose('logs', '--no-color', '--tail', '80', 'install');
    for (const secret of [password, 'disposable_only']) {
      logs = logs.replaceAll(secret, '[redacted]');
    }
    console.error('Disposable restore installer diagnostics:', logs);
  } catch (diagnosticError) {
    console.error('Restore diagnostics unavailable:', diagnosticError.message);
  }
  throw error;
} finally {
  const cleanup = [];
  if (configured) {
    for (const name of route ? [project] : [recovery, project]) {
      activeProject = name;
      try {
        if (existsSync(resolve(directoryFor(name), 'deploy')))
          compose(...clearFixtureDeploymentState);
      } catch (error) {
        cleanup.push(error);
      } finally {
        try {
          compose('down', '--volumes', '--remove-orphans');
        } catch (error) {
          cleanup.push(error);
        }
      }
    }
  }
  rmSync(base, { recursive: true, force: true });
  if (cleanup.length)
    throw new AggregateError(
      cleanup,
      'Failed to remove disposable restore resources',
    );
}
