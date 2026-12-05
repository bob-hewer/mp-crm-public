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
  const [record, output, option] = process.argv.slice(2);
  if (
    !record ||
    !output ||
    (option && option !== '--local-registry') ||
    process.argv.length > 5
  )
    throw new Error(
      'Usage: node scripts/ci/release-bundle.mjs <image-evidence.json> <output-directory> [--local-registry]',
    );
  const evidence = JSON.parse(readFileSync(record, 'utf8'));
  const [repository] = evidence.candidate.split('@');
  const local = option === '--local-registry';
  if (local && !/^localhost:[1-9]\d{0,4}\/mp-crm$/.test(repository))
    throw new Error('Local verification requires a loopback registry');
  const reference = local
    ? `${repository}@${evidence.digest}`
    : candidateReference(repository, evidence.digest);
  if (
    !/^sha256:[a-f0-9]{64}$/.test(evidence.digest) ||
    reference !== evidence.candidate
  )
    throw new Error('Candidate image and digest differ');
  const head = execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  if (head !== evidence.commit)
    throw new Error('Image evidence and source revision differ');
  const version = publicationVersion((file) =>
    execFileSync('git', ['show', head + ':' + file], { encoding: 'utf8' }),
  );
  if (local) {
    const [image] = JSON.parse(
      execFileSync('docker', ['image', 'inspect', reference]),
    );
    const labels = image.Config.Labels;
    if (
      !image.RepoDigests.includes(reference) ||
      labels?.['org.opencontainers.image.revision'] !== head ||
      labels?.['org.opencontainers.image.version'] !== version
    )
      throw new Error(
        'Locally loaded production image differs from the release evidence',
      );
  }
  const directory = mkdtempSync(join(tmpdir(), 'mp-crm-deployment-'));
  try {
    const paths = [
      'compose.yaml',
      'compose.https.yaml',
      'compose.external-postgres.yaml',
      'compose.external-proxy.yaml',
      'compose.external-data.yaml',
      'deploy/INSTALL.md',
      'deploy/crm.sh',
      'deploy/release.py',
      'deploy/storage_snapshot.py',
      ...['LICENSE', 'THIRD_PARTY_NOTICES.md'].filter(existsSync),
    ];
    const source = execFileSync('git', ['archive', head, '--', ...paths], {
      maxBuffer: 8 * 1024 * 1024,
    });
    execFileSync('tar', ['-xf', '-', '-C', directory], { input: source });
    const manifest = 'deploy/release.json';
    const template = execFileSync(
      'git',
      ['show', head + ':deploy/prod.env.example'],
      { encoding: 'utf8' },
    );
    if (template.match(/^MP_CRM_IMAGE=.*$/gm)?.length !== 1)
      throw new Error('Production template must declare exactly one image');
    writeFileSync(
      join(directory, '.env.example'),
      template.replace(/^MP_CRM_IMAGE=.*$/m, `MP_CRM_IMAGE=${reference}`),
    );
    paths.push(manifest, '.env.example');
    writeFileSync(
      join(directory, manifest),
      JSON.stringify({ version, commit: head, image: reference }, null, 2) +
        '\n',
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
    // Exercise the same verified extraction path the installer and updater use
    // before recording this archive as publication evidence.
    const extracted = join(directory, 'verified');
    const installed = execFileSync(
      'python3',
      [
        join(directory, 'deploy/release.py'),
        'unpack',
        version,
        resolve(output),
        extracted,
      ],
      { encoding: 'utf8' },
    ).trim();
    if (installed !== reference)
      throw new Error('Installed bundle does not select the verified image');
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}
