import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function stageDeployment(read, directory, image) {
  const paths = [
    'LICENSE',
    'deploy/INSTALL.md',
    'deploy/release.py',
    'deploy/go-backup.py',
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
    if (path === 'compose.yaml') {
      const pin = 'x-crm-image: &crm-image ';
      const pattern = /^x-crm-image: &crm-image \$\{MP_CRM_IMAGE:\?[^}]+\}$/m;
      if (!pattern.test(data))
        throw new Error('Production image anchor missing');
      data = data.replace(pattern, pin + image);
    }
    const file = join(directory, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data, { mode: path.endsWith('.sh') ? 0o700 : 0o600 });
    // The container runs the bind-mounted initialization file as postgres.
    if (path === 'deploy/go-dev/10-crm-owner.sql') chmodSync(file, 0o644);
  }
  return paths;
}
