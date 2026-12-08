import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validatePreviousRelease } from './previous-release.mjs';
import { compareVersions } from './version.mjs';

export const deploymentProtocolFloor = '0.1.0-alpha.3';

export function upgradeQualification(candidateVersion, previous) {
  if (
    compareVersions(candidateVersion, deploymentProtocolFloor) <= 0 &&
    (previous === null ||
      compareVersions(
        validatePreviousRelease(previous).tag.slice(1),
        deploymentProtocolFloor,
      ) < 0)
  ) {
    return `No earlier published release supports the Compose deployment protocol starting at ${deploymentProtocolFloor}.`;
  }
  throw new Error(
    `Release ${candidateVersion} requires a verified Compose transition matrix in both directions for every supported pair, including user changes after upgrade. No such matrix is configured.`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [candidate, evidenceFile] = process.argv.slice(2);
  assert.ok(
    candidate && evidenceFile && process.argv.length === 4,
    'Usage: node scripts/ci/upgrade-drill.mjs <candidate-image> <previous-release.json>',
  );
  const { version } = JSON.parse(
    readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
  );
  console.info(
    upgradeQualification(
      version,
      JSON.parse(readFileSync(evidenceFile, 'utf8')),
    ),
  );
}
