import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const documentation =
  /^(?:docs\/.*\.md|README\.md|CONTRIBUTING\.md|CHANGELOG\.md|SECURITY\.md|AGENTS\.md)$/;
const suites = ['docs', 'ci', 'server', 'client'];
const areas = [
  [
    'identity',
    /auth|login|identity|account|credential|password|session|invitation|token/,
  ],
  ['acl', /acl|permissions?|access.control|\brbac\b|grants?/],
  ['metadata', /metadata|configuration|publisher|migration|schema|factory/],
  [
    'transactions',
    /transaction|database|idempot|concurren|integrity|race.condition|lock/,
  ],
  ['records', /record|relation|quer(?:y|ies)|filters?|table|kanban|calendar/],
  ['fields', /field|formula|calculation|options|value|validation/],
  ['files', /files|attachments?|uploads?|storage|export|import/],
  [
    'workflows',
    /workflow|automation|execut(?:ion|or)|worker|task|pipeline|schedule|job/,
  ],
  ['integrations', /integration|webhook|external/],
  [
    'collaboration',
    /collaboration|live.update|live.subscri|notification|presence/,
  ],
  [
    'operations',
    /backup|restor|recover|rollback|bootstrap|releas|deploy|install/,
  ],
  [
    'client',
    /component|(?:^|[-_/.])ui(?:[-_/.]|$)|i18n|translations?|locale|routing|display|presentation|icons?|themes?|geometry|width/,
  ],
];
const critical = new Set([
  'identity',
  'acl',
  'metadata',
  'transactions',
  'operations',
]);
const secondary =
  /(?:icon-picker|icon-catalogue|record-action-button-icons|font-picker|colors?-palette|date-label|tooltip|locale-label|widget-label-width)/;

export function classifyTest(path, source = '') {
  let runner;
  let types;
  if (/^app\/server\/tests\/test_.+\.py$/.test(path)) {
    runner = 'pytest';
    types = ['unit'];
    if (/pytest\.mark\.integration\b/.test(source)) types = ['integration'];
  } else if (/^app\/client\/tests\/unit\/.+\.test\.ts$/.test(path)) {
    runner = 'vitest';
    types = ['unit'];
  } else if (/^app\/client\/tests\/e2e\/.+\.spec\.ts$/.test(path)) {
    runner = 'playwright';
    types = ['e2e'];
  } else if (
    /^(app\/client\/tests\/server|scripts\/ci)\/.+\.test\.mjs$/.test(path)
  ) {
    runner = 'node';
    types = ['unit'];
  } else if (
    /^scripts\/ci\/(installed-release|lifecycle|restore-drill|upgrade-drill)\.mjs$/.test(path)
  ) {
    runner = 'workflow';
    types = ['operational'];
  } else if (path === 'deploy/tests/caddy.test.mjs') {
    runner = 'node';
    types = ['operational', 'contract'];
  } else if (/^deploy\/tests\/(installer|storage_snapshot)\.py$/.test(path)) {
    runner = 'python';
    types = ['operational', 'contract'];
  } else if (
    /^deploy\/tests\/(compose-contract|launcher-development|install-host)\.sh$/.test(path)
  ) {
    runner = 'bash';
    types = ['operational', 'contract'];
  } else if (
    /^app\/server\/scripts\/verify_(?:database_recovery|pytest_isolation)\.py$/.test(
      path,
    )
  ) {
    runner = 'python';
    types = ['operational'];
  } else if (
    /^app\/server\/tests\/automation_f7_(?:mixed|runtime)\.py$/.test(path)
  ) {
    runner = 'python';
    types = ['performance'];
  } else return null;

  if (
    !types.includes('contract') &&
    /(?:contract|parity)(?:[-_.]|$)/.test(path)
  )
    types = [...types.filter((type) => type !== 'unit'), 'contract'];
  if (/(?:benchmark|performance|perf|sql_baseline)(?:[-_.]|$)/.test(path))
    types = [...types.filter((type) => type !== 'unit'), 'performance'];
  const name = path.split('/').at(-1);
  // Names express the scenario; imports supply a second mapping only when
  // a generic test name leaves its owning mechanism unclear.
  let coverage = areas
    .filter(([, pattern]) => pattern.test(name))
    .map(([area]) => area);
  if (!coverage.length) {
    const imports = source
      .split('\n')
      .filter((line) => /(?:^from |^import |\bfrom ['"])/.test(line))
      .join('\n');
    coverage = areas
      .filter(([, pattern]) => pattern.test(imports))
      .map(([area]) => area);
  }
  if (types.includes('operational'))
    coverage = [...new Set([...coverage, 'operations'])];
  const unknown = coverage.length === 0;
  const priority =
    unknown || coverage.some((area) => critical.has(area))
      ? 'P0'
      : secondary.test(name)
        ? 'P2'
        : 'P1';
  return { runner, types, priority, areas: unknown ? ['shared'] : coverage };
}

export function planChecks(paths, { target = 'local', expand = false } = {}) {
  const full = (reason) => ({ reason, suites: [...suites], smoke: true });
  if (expand) return full('explicit expansion');
  if (!paths?.length) return full('change range unavailable or empty');
  if (target === 'release') return full('release baseline');
  const changed = paths.filter((path) => !documentation.test(path));
  if (!changed.length)
    return { reason: 'documentation only', suites: ['docs'], smoke: false };
  if (
    changed.every((path) => /^app\/client\/(?:src\/|tests\/unit\/)/.test(path))
  ) {
    // Shared frontend mechanisms are intentionally checked together. Runtime
    // acceptance on main still verifies the wired client against a real API.
    return {
      reason: 'affected areas: client',
      suites: ['docs', 'ci', 'client'],
      smoke: target === 'main',
    };
  }
  // Contracts, server code, build settings and unrecognized paths can cross a
  // runtime boundary. Keep consumers until a narrower proof exists.
  return full('shared, server, operational, or unmapped impact');
}

export function changedPaths(root, base) {
  if (!base) return undefined;
  try {
    const git = (...args) =>
      execFileSync('git', args, {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    const sha = git(
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${base}^{commit}`,
    ).trim();
    const paths = [
      ...git('diff', '--name-only', '--no-renames', '-z', sha, '--').split(
        '\0',
      ),
      ...git('ls-files', '--others', '--exclude-standard', '-z').split('\0'),
    ];
    return [...new Set(paths.filter(Boolean))].sort();
  } catch (error) {
    console.error(
      `Cannot resolve affected files: ${error.message}. Using the full plan.`,
    );
    return undefined;
  }
}

export function inventory(root) {
  const roots = [
    'app/server/tests',
    'app/server/scripts',
    'app/client/tests',
    'scripts/ci',
    'deploy/tests',
  ];
  return roots
    .flatMap((directory) =>
      readdirSync(join(root, directory), {
        recursive: true,
        withFileTypes: true,
      })
        .filter((entry) => entry.isFile())
        .map((entry) =>
          join(entry.parentPath, entry.name)
            .slice(root.length)
            .replace(/^\//, ''),
        )
        .map((path) => {
          const classification = classifyTest(path);
          if (!classification) return null;
          return {
            path,
            ...classifyTest(path, readFileSync(join(root, path), 'utf8')),
          };
        })
        .filter(Boolean),
    )
    .sort((a, b) => a.path.localeCompare(b.path));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const options = process.argv.slice(2);
  if (options[0] === '--inventory' && options.length === 1) {
    console.log(JSON.stringify(inventory(root), null, 2));
  } else {
    const [target, base, extra] = options;
    if (
      !['local', 'main', 'develop', 'release'].includes(target) ||
      (extra && extra !== '--expand')
    )
      throw new Error(
        'Expected --inventory or <local|main|develop|release> [base] [--expand]',
      );
    const plan = planChecks(changedPaths(root, base), {
      target,
      expand: extra === '--expand',
    });
    console.log(JSON.stringify(plan));
  }
}
