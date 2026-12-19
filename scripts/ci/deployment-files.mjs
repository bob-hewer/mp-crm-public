import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function releaseTemplate(template, repository, version) {
  return template
    .replace(
      /^MP_CRM_IMAGE_REPOSITORY=$/m,
      'MP_CRM_IMAGE_REPOSITORY=' + repository,
    )
    .replace(/^MP_CRM_IMAGE_TAG=$/m, 'MP_CRM_IMAGE_TAG=' + version);
}

export function stageDeployment(read, directory, release) {
  const paths = [
    'LICENSE',
    'deploy/INSTALL.md',
    'deploy/crm.sh',
    'deploy/release.py',
    'deploy/go-backup.py',
    'deploy/migrate-data.py',
    'deploy/go-production/compose.yaml',
    'deploy/go-dev/start-postgres.sh',
    'deploy/go-dev/start-redis.sh',
    'deploy/go-dev/10-crm-owner.sql',
    'scripts/dev/test-up.sh',
    'scripts/dev/test-down.sh',
    '.env.example',
    'compose.yaml',
  ];
  for (const path of paths) {
    const source = ['.env.example', 'compose.yaml'].includes(path)
      ? 'deploy/go-production/' + path
      : path;
    let data = read(source);
    if (path === '.env.example' && release)
      data = releaseTemplate(data, release.repository, release.version);
    const file = join(directory, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data, { mode: path.endsWith('.sh') ? 0o700 : 0o600 });
    // The container runs the bind-mounted initialization file as postgres.
    if (path === 'deploy/go-dev/10-crm-owner.sql') chmodSync(file, 0o644);
  }
  return paths;
}
