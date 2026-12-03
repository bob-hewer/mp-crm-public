import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validatePreviousRelease } from './previous-release.mjs';

const [candidate, evidenceFile] = process.argv.slice(2);
assert.ok(
  candidate && evidenceFile && process.argv.length === 4,
  'Usage: node scripts/ci/upgrade-drill.mjs <candidate-image> <previous-release.json>',
);
const previous = JSON.parse(readFileSync(evidenceFile, 'utf8'));
if (previous === null) {
  console.info(
    'No previous public release exists, so there is no public upgrade path to exercise.',
  );
} else {
  validatePreviousRelease(previous);
  execFileSync('docker', ['pull', previous.image], { stdio: 'inherit' });
  const imageRevision = execFileSync(
    'docker',
    [
      'image',
      'inspect',
      '--format',
      '{{ index .Config.Labels "org.opencontainers.image.revision" }}',
      previous.image,
    ],
    { encoding: 'utf8' },
  ).trim();
  assert.equal(
    imageRevision,
    previous.commit,
    'Previous release image must be built from its exact release revision',
  );
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL('./restore-drill.mjs', import.meta.url)),
      previous.image,
      '--upgrade-to',
      candidate,
    ],
    { stdio: 'inherit' },
  );
}
