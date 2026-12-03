import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { changedPaths, inventory, planChecks } from './test-selection.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const server = fileURLToPath(new URL('../../app/server/', import.meta.url));
function run(command, args, cwd = root) {
  console.info(`Running ${command} ${args.slice(0, 5).join(' ')}`);
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
const uv = (...args) => run('uv', ['run', '--locked', ...args], server);
const client = (...args) => run('pnpm', ['--dir', 'app', ...args]);
const node = (...args) => run(process.execPath, args);
const integration = ['MP_CRM_TEST_DATABASE_URL', 'MP_CRM_TEST_REDIS_URL'];
const args = process.argv.slice(2);
const requireIntegration = args.includes('--require-integration');
const priorityOnly = args.includes('--critical');
const serverFormat = () => uv('ruff', 'format', '--check', '.');
const clientFormat = () => client('format:check');
const serverStatic = () => {
  uv('ruff', 'check', '.');
  uv('pyright');
};
const clientStatic = () => {
  for (const script of [
    'prepare:ui',
    'architecture:check',
    'localization:check',
    'typecheck',
    'lint',
  ])
    client(script);
};
const ciTest = () => node('--test', 'scripts/ci/*.test.mjs');
function ciStatic() {
  node('scripts/ci/validate-contracts.mjs');
  for (const directory of ['deploy', 'app/local']) {
    if (!existsSync(root + directory)) continue;
    for (const entry of readdirSync(root + directory, {
      recursive: true,
      withFileTypes: true,
    })) {
      if (entry.isFile() && entry.name.endsWith('.sh'))
        run('bash', ['-n', `${entry.parentPath}/${entry.name}`]);
    }
  }
}

function serverTests() {
  if (requireIntegration) {
    const missing = integration.filter((name) => !process.env[name]?.trim());
    if (missing.length)
      throw new Error(
        `Required integration testing needs disposable services; missing: ${missing.join(', ')}`,
      );
  }
  const filters = process.env.MP_CRM_TEST_DATABASE_URL?.trim()
    ? []
    : ['-m', 'not integration'];
  if (filters.length)
    console.info(
      'PostgreSQL integration tests excluded: MP_CRM_TEST_DATABASE_URL is unset.',
    );
  const selected = priorityOnly
    ? inventory(root)
        .filter(
          ({ runner, priority }) => runner === 'pytest' && priority === 'P0',
        )
        .map(({ path }) => path.replace('app/server/', ''))
    : [];
  uv('pytest', ...filters, ...selected);
}
function clientTests() {
  const selected = priorityOnly
    ? inventory(root)
        .filter(
          ({ runner, priority }) => runner === 'vitest' && priority === 'P0',
        )
        .map(({ path }) => path.replace('app/', ''))
    : [];
  client('test', ...selected);
  client('test:server');
}
function suite(name) {
  switch (name) {
    case 'docs':
      node('scripts/ci/check-docs.mjs');
      break;
    case 'ci':
      ciStatic();
      ciTest();
      break;
    case 'server':
      serverFormat();
      serverStatic();
      serverTests();
      run('uv', ['build', '--project', 'app/server']);
      break;
    case 'client':
      clientFormat();
      clientStatic();
      clientTests();
      client('build');
      break;
    default:
      throw new Error(`Unknown suite: ${name}`);
  }
}

switch (args[0]) {
  case 'format':
    serverFormat();
    clientFormat();
    client(
      'exec',
      'prettier',
      '--check',
      '../scripts/ci/*.mjs',
      '../.github/workflows/*.yml',
      '../compose*.yaml',
      '../package.json',
    );
    break;
  case 'static':
    serverStatic();
    clientStatic();
    ciStatic();
    ciTest();
    break;
  case 'test':
    serverTests();
    clientTests();
    ciTest();
    break;
  case 'suite':
    suite(args[1]);
    break;
  case 'affected': {
    const plan = planChecks(changedPaths(root, args[1]), {
      expand: args.includes('--expand'),
    });
    console.info(JSON.stringify(plan));
    for (const name of plan.suites) suite(name);
    if (plan.smoke)
      console.info(
        'A build or contract changed. Exercise the applicable runtime checks from docs/TESTING.md.',
      );
    break;
  }
  default:
    throw new Error(
      'Expected format, static, test, suite <scope>, or affected <git-base>',
    );
}
