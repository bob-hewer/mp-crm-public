import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
const bundle = join(instance, '.runtime', 'releases', evidence.version);
const crm = join(instance, 'deploy/crm.sh');
let configured = false;
try {
  mkdirSync(bundle, { recursive: true });
  const image = execFileSync(
    'python3',
    ['deploy/release.py', 'unpack', evidence.version, assets, bundle],
    { encoding: 'utf8' },
  ).trim();
  assert.equal(image, evidence.candidate);
  execFileSync('bash', [
    join(bundle, 'deploy/crm.sh'),
    'link-release',
    instance,
  ]);
  const template = readFileSync(join(bundle, '.env.example'), 'utf8');
  assert.equal(template.match(/^MP_CRM_IMAGE=(.*)$/m)?.[1], image);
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
    POSTGRES_USER: 'mp_crm_owner',
    POSTGRES_PASSWORD: randomUUID(),
    MP_CRM_RUNTIME_DATABASE_PASSWORD: randomUUID(),
    MP_CRM_PUBLISHER_DATABASE_PASSWORD: randomUUID(),
    MP_CRM_AUTH_WEB_ORIGIN: origin,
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
  configured = true;
  execFileSync('bash', [crm, 'initialize', email], {
    input: password + '\n',
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  // Trust only this disposable Caddy instance's CA and only for this process.
  const certificate = join(instance, 'test-root.crt');
  writeFileSync(
    certificate,
    execFileSync('bash', [
      crm,
      'compose',
      'exec',
      '-T',
      'web',
      'cat',
      '/data/caddy/pki/authorities/local/root.crt',
    ]),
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
request = Request(origin + "/api/auth/login", data=sys.stdin.buffer.read(),
                  headers={"Origin": origin, "Content-Type": "application/json"})
with urlopen(request, timeout=10) as response:
    session = json.load(response)
    assert session["csrfToken"] and response.headers.get("Set-Cookie")
`,
      origin,
    ],
    {
      input: JSON.stringify({ email, password }),
      env: { ...process.env, SSL_CERT_FILE: certificate },
    },
  );
  console.info(
    'Installed release archive passed client, API and administrator login checks',
  );
} finally {
  if (configured)
    execFileSync(
      'bash',
      [crm, 'compose', 'down', '--volumes', '--remove-orphans'],
      { stdio: 'inherit' },
    );
  rmSync(instance, { recursive: true, force: true });
}
