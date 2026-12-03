import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { imageDigest } from './publish-release.mjs';

const requireState = (condition, message) => {
  if (!condition) throw new Error(message);
};

export function candidateReference(repository, digest) {
  requireState(
    /^ghcr\.io\/[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repository) &&
      /^sha256:[a-f0-9]{64}$/.test(digest),
    'Expected an immutable GHCR production candidate digest',
  );
  return `${repository}@${digest}`;
}

export function verifyCandidate(run, reference, head) {
  requireState(
    /^ghcr\.io\/[a-z0-9_.-]+\/[a-z0-9_.-]+@sha256:[a-f0-9]{64}$/.test(
      reference,
    ) && /^[a-f0-9]{40}$/.test(head),
    'Expected exact candidate digest and commit',
  );
  run('docker', ['pull', reference]);
  const inspected = JSON.parse(
    run('docker', ['image', 'inspect', reference]),
  )[0];
  requireState(
    inspected.Config?.Labels?.['org.opencontainers.image.revision'] === head &&
      inspected.RepoDigests?.includes(reference),
    'Pulled production candidate does not match its commit and digest',
  );
  run('docker', [
    'run',
    '--rm',
    '--network',
    'none',
    '--entrypoint',
    'python',
    reference,
    '-c',
    "import importlib.metadata; import mp_crm.bootstrap.application; from pathlib import Path; assert importlib.metadata.version('mp-crm-server'); assert Path('/app/client/dist/index.html').is_file(); assert Path('/usr/bin/caddy').is_file(); assert Path('/etc/caddy/Caddyfile').is_file()",
  ]);
  return { commit: head, reference, imageId: inspected.Id };
}

export function recordCandidate(run, repository, digest, head) {
  const reference = candidateReference(repository, digest);
  requireState(/^[a-f0-9]{40}$/.test(head), 'Expected exact candidate commit');
  requireState(
    imageDigest(run, reference) === digest,
    'Candidate digest changed',
  );
  return { commit: head, candidate: reference, digest };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const run = (command, args) =>
    execFileSync(command, args, {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'verify')
    console.info(JSON.stringify(verifyCandidate(run, ...args)));
  else if (mode === 'record')
    console.info(JSON.stringify(recordCandidate(run, ...args)));
  else
    throw new Error(
      'Expected verify <repository@digest> <sha> or record <repository> <digest> <sha>',
    );
}
