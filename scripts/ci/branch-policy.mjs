import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function verifyBranch({ target, source, mergedDevelopHistory }) {
  if (!['main', 'develop'].includes(target))
    throw new Error('Unsupported pull request target');
  if (
    target === 'main' &&
    (source === 'main' ||
      source === 'develop' ||
      source.startsWith('integration/') ||
      mergedDevelopHistory)
  )
    throw new Error(
      'Main accepts working branches based on main, without develop integration history',
    );
  if (target === 'develop' && source === 'develop')
    throw new Error('Develop cannot integrate itself');
}

function hasDevelopHistory(base, head) {
  const git = (...args) =>
    execFileSync('git', args, { encoding: 'utf8' }).trim();
  const exists = spawnSync('git', [
    'show-ref',
    '--verify',
    '--quiet',
    'refs/remotes/origin/develop',
  ]);
  if (exists.status === 1) return false; // Before the first integration branch exists.
  if (exists.status !== 0 || exists.error)
    throw exists.error ?? new Error('Cannot inspect develop');
  const integrationCommits = git(
    'rev-list',
    '--first-parent',
    'origin/develop',
    '--not',
    base,
  )
    .split('\n')
    .filter(Boolean);
  if (!integrationCommits.length) return false;
  const incoming = new Set(git('rev-list', head, '--not', base).split('\n'));
  return integrationCommits.some((commit) => incoming.has(commit));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [target, source, base, head] = process.argv.slice(2);
  if (!source || !/^[a-f0-9]{40}$/.test(base) || !/^[a-f0-9]{40}$/.test(head))
    throw new Error(
      'Expected base and head branch names with exact GitHub commit IDs',
    );
  verifyBranch({
    target,
    source,
    mergedDevelopHistory: target === 'main' && hasDevelopHistory(base, head),
  });
}
