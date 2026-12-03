import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { candidateReference } from './release-artifact.mjs';
import { publicationVersion } from './publish-release.mjs';
import { deploymentName, sha256 } from './deployment-artifact.mjs';

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [record, output] = process.argv.slice(2);
  if (!record || !output || process.argv.length !== 4)
    throw new Error(
      'Usage: node scripts/ci/release-bundle.mjs <image-evidence.json> <output-directory>',
    );
  const evidence = JSON.parse(readFileSync(record, 'utf8'));
  const [repository] = evidence.candidate.split('@');
  if (candidateReference(repository, evidence.digest) !== evidence.candidate)
    throw new Error('Candidate image and digest differ');
  const head = execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  if (head !== evidence.commit)
    throw new Error('Image evidence and source revision differ');
  const version = publicationVersion((file) => readFileSync(file, 'utf8'));
  const directory = mkdtempSync(join(tmpdir(), 'mp-crm-deployment-'));
  try {
    const paths = [
      'compose.yaml',
      'compose.https.yaml',
      'compose.external-postgres.yaml',
      '.env.example',
      'deploy/crm.sh',
      'deploy/prod.env.example',
      'docs/OPERATIONS.md',
      ...['LICENSE', 'THIRD_PARTY_NOTICES.md'].filter(existsSync),
    ];
    const source = execFileSync('git', ['archive', head, '--', ...paths], {
      maxBuffer: 8 * 1024 * 1024,
    });
    execFileSync('tar', ['-xf', '-', '-C', directory], { input: source });
    const settings = join(directory, 'deploy/prod.env.example');
    const template = readFileSync(settings, 'utf8');
    if (!/^MP_CRM_IMAGE=.+$/m.test(template))
      throw new Error('Release environment example has no image assignment');
    writeFileSync(
      settings,
      template.replace(
        /^MP_CRM_IMAGE=.+$/m,
        `MP_CRM_IMAGE=${evidence.candidate}`,
      ),
    );
    execFileSync('bash', ['-n', join(directory, 'deploy/crm.sh')]);
    mkdirSync(output, { recursive: true });
    const name = deploymentName(version);
    const archive = resolve(output, name);
    execFileSync(
      'tar',
      [
        '-czf',
        archive,
        '--mtime=@0',
        '--sort=name',
        '--owner=0',
        '--group=0',
        '--numeric-owner',
        '-C',
        directory,
        ...paths,
      ],
      { env: { ...process.env, LC_ALL: 'C' } },
    );
    const checksum = sha256(readFileSync(archive));
    writeFileSync(
      resolve(output, `${name}.sha256`),
      `${checksum.slice(7)}  ${name}\n`,
    );
    writeFileSync(
      resolve(output, 'release-artifact.json'),
      JSON.stringify(
        {
          ...evidence,
          version,
          deployment: { name, checksum },
        },
        null,
        2,
      ) + '\n',
    );
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}
