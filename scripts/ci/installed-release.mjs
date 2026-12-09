import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { clearFixtureDeploymentState } from './deployment-transition-proof.mjs';
import { loopbackPort } from './loopback-port.mjs';

const assets = resolve(process.argv[2]);
const evidence = JSON.parse(
  readFileSync(join(assets, 'release-artifact.json')),
);
const instance = mkdtempSync(join(tmpdir(), 'mp-crm-release-smoke-'));
// Keep internal service aliases within the 63-character DNS label limit.
const project = 'mp-crm-release-' + randomUUID().slice(0, 8);
const origin = `https://localhost:${await loopbackPort()}`;
const email = 'admin@ci.example.org';
const password = randomUUID();
const crm = join(instance, 'deploy/crm.sh');
let composeEnvironment;
try {
  const image = execFileSync(
    'python3',
    ['deploy/release.py', 'unpack', evidence.version, assets, instance],
    { encoding: 'utf8' },
  ).trim();
  assert.equal(image, evidence.candidate);
  const template = readFileSync(join(instance, '.env.example'), 'utf8');
  assert.ok(
    template ===
      readFileSync(new URL('../../.env.example', import.meta.url), 'utf8'),
    'Release archive must include the unmodified root environment template',
  );
  const settings = {
    ...Object.fromEntries(
      template
        .split('\n')
        .filter((line) => /^[A-Z][A-Z_0-9]*=/.test(line))
        .map((line) => {
          const index = line.indexOf('=');
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    ),
    COMPOSE_PROJECT_NAME: project,
    DB_HOST: 'db',
    DB_PORT: '5432',
    DB_NAME: 'mp_crm',
    DB_USER: 'mp_crm_owner',
    DB_PASSWORD: randomUUID(),
    MP_CRM_URL: origin,
    WEB_HOST: '127.0.0.1',
    WEB_HTTP_PORT: String(await loopbackPort()),
    MP_CRM_WEB_ADDRESS: 'localhost',
    WEB_PORT: new URL(origin).port,
  };
  writeFileSync(
    join(instance, '.env'),
    Object.entries(settings)
      .map(([k, v]) => k + '=' + v + '\n')
      .join(''),
    { mode: 0o600 },
  );
  writeFileSync(join(instance, '.crm-options'), '--https\n');
  composeEnvironment = { ...process.env, MP_CRM_IMAGE_REF: image };
  execFileSync('bash', [crm, 'start'], {
    env: composeEnvironment,
    stdio: 'inherit',
  });
  // Trust only this disposable Caddy instance's CA and only for this process.
  const certificate = join(instance, 'test-root.crt');
  writeFileSync(
    certificate,
    execFileSync(
      'bash',
      [
        crm,
        'compose',
        'exec',
        '-T',
        'web',
        'cat',
        '/data/caddy/pki/authorities/local/root.crt',
      ],
      { env: composeEnvironment },
    ),
  );
  execFileSync(
    'python3',
    [
      '-c',
      `
import json
import sys
from urllib.request import Request, urlopen
sys.path.insert(0, "deploy")
from install import ready
origin = sys.argv[1]
ready(origin)
account = json.load(sys.stdin)
headers = {"Origin": origin, "Content-Type": "application/json"}

def request(path, data=None):
    payload = None if data is None else json.dumps(data).encode()
    return urlopen(Request(origin + "/api/auth/" + path, data=payload, headers=headers), timeout=10)

with request("setup") as response:
    assert json.load(response)["pending"] is True
with request("setup", account) as response:
    assert response.status == 204
with request("setup") as response:
    assert json.load(response)["pending"] is False
with request("login", {"email": account["email"], "password": account["password"]}) as response:
    session = json.load(response)
    assert session["csrfToken"] and response.headers.get("Set-Cookie")
`,
      origin,
    ],
    {
      input: JSON.stringify({
        email,
        password,
        displayName: 'Administrator',
      }),
      env: { ...process.env, SSL_CERT_FILE: certificate },
    },
  );
  console.info(
    'Installed release archive passed client, API, first administrator setup and login checks',
  );
} finally {
  try {
    if (composeEnvironment) {
      const compose = (...args) =>
        execFileSync(
          'docker',
          [
            'compose',
            '--project-name',
            project,
            '--env-file',
            join(instance, '.env'),
            '-f',
            join(instance, 'compose.yaml'),
            '-f',
            join(instance, 'compose.https.yaml'),
            ...args,
          ],
          { env: composeEnvironment, stdio: 'inherit' },
        );
      try {
        compose(...clearFixtureDeploymentState);
      } finally {
        compose('down', '--volumes', '--remove-orphans');
      }
    }
  } finally {
    rmSync(instance, { recursive: true, force: true });
  }
}
