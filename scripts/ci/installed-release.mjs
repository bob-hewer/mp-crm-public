import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { verifyInstallation } from './lifecycle.mjs';
import { releaseTemplate } from './deployment-files.mjs';

const assets = resolve(process.argv[2]);
const evidence = JSON.parse(
  readFileSync(join(assets, 'release-artifact.json')),
);
const instance = mkdtempSync(join(tmpdir(), 'mp-crm-release-smoke-'));
try {
  const image = execFileSync(
    'python3',
    ['deploy/release.py', 'unpack', evidence.version, assets, instance],
    { encoding: 'utf8' },
  ).trim();
  assert.equal(image, evidence.candidate);
  assert.equal(
    readFileSync(join(instance, '.env.example'), 'utf8'),
    releaseTemplate(
      readFileSync('deploy/go-production/.env.example', 'utf8'),
      image.split('@')[0],
      evidence.version,
    ),
  );
  await verifyInstallation(instance, image);
} finally {
  rmSync(instance, { recursive: true, force: true });
}
