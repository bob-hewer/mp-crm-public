// Dependencies point from the consumer to what it uses. Shared metadata and
// dependency injection cross module boundaries that import graphs cannot see.
export const dependencies = {
  acl: [],
  identity: [],
  cache: [],
  metadata: [],
  fields: [],
  transactions: [],
  records: ['fields', 'metadata', 'acl', 'cache', 'transactions'],
  files: ['records'],
  workflows: ['records', 'identity', 'transactions'],
  integrations: ['workflows'],
  collaboration: ['records', 'identity'],
  server: [
    'acl',
    'identity',
    'cache',
    'metadata',
    'fields',
    'transactions',
    'records',
    'files',
    'workflows',
    'integrations',
    'collaboration',
  ],
  api: ['server'],
  worker: ['server'],
  client: ['api'],
  browser: ['client'],
  edge: [],
  deployment: ['server', 'edge'],
  recovery: ['deployment', 'worker'],
  testing: [],
  ci: [],
  version: [],
};

// A new source boundary needs an owner; changes outside these roots expand the plan.
const sourceRoots = {
  acl: [
    'app/server/src/mp_crm/core/access/',
    'app/server/src/mp_crm/security/',
  ],
  identity: [
    'app/server/src/mp_crm/core/auth/',
    'app/server/src/mp_crm/core/identity/',
  ],
  cache: ['app/server/src/mp_crm/core/cache/', 'app/server/src/mp_crm/cache/'],
  metadata: [
    'app/server/src/mp_crm/core/configuration/',
    'app/server/src/mp_crm/core/metadata/',
    'app/resources/server/',
  ],
  fields: [
    'app/server/src/mp_crm/fields/',
    'app/server/src/mp_crm/calculations/',
    'app/server/src/mp_crm/options/',
  ],
  transactions: [
    'app/server/src/mp_crm/orm/',
    'app/server/src/mp_crm/core/contracts/',
  ],
  records: [
    'app/server/src/mp_crm/records/',
    'app/server/src/mp_crm/relations/',
    'app/server/src/mp_crm/presentation/',
    'app/server/src/mp_crm/pipelines/',
    'app/server/src/mp_crm/resources/',
  ],
  workflows: [
    'app/server/src/mp_crm/core/workflows/',
    'app/server/src/mp_crm/core/execution/',
  ],
  files: ['app/server/src/mp_crm/files/'],
  collaboration: ['app/server/src/mp_crm/core/collaboration/'],
  integrations: ['app/server/src/mp_crm/core/integrations/'],
  server: [
    'app/server/src/mp_crm/bootstrap/',
    'app/server/src/mp_crm/core/config/',
    'app/server/src/mp_crm/core/presentation/',
  ],
  api: ['app/server/src/mp_crm/api/'],
  worker: ['app/server/src/mp_crm/workers/'],
  client: [
    'app/client/src/core/',
    'app/client/src/platform/',
    'app/client/src/bootstrap/',
    'app/client/src/styles/',
  ],
};

export function sourceArea(path) {
  return Object.entries(sourceRoots).find(([, roots]) =>
    roots.some((root) => path.startsWith(root)),
  )?.[0];
}

export function consumers(areas) {
  const affected = new Set(areas);
  for (const area of affected) {
    for (const [consumer, inputs] of Object.entries(dependencies))
      if (inputs.includes(area)) affected.add(consumer);
  }
  return affected;
}

// Standalone checks have entry points outside test runner discovery. Some
// are intentionally owned by one driver to prevent double-running a drill.
const operations = {
  'deploy/tests/install-host.sh': ['bash', 'compose', ['deployment']],
  'deploy/tests/installer.py': ['python', 'compose', ['deployment']],
  'deploy/tests/test-stands.py': ['python', 'compose', ['deployment']],
  'deploy/tests/storage_snapshot.py': ['python', 'compose', ['recovery']],
  'scripts/ci/installed-release.mjs': [
    'workflow',
    'release-install',
    ['deployment'],
  ],
  'deploy/tests/compose-contract.sh': ['bash', 'compose', ['deployment']],
  'deploy/tests/compose-single-owner.sh': ['bash', 'compose', ['deployment']],
  'deploy/tests/launcher-development.sh': ['bash', 'compose', ['deployment']],
  'deploy/tests/caddy.test.mjs': ['node', 'caddy', ['edge']],
  'scripts/ci/lifecycle.mjs': [
    'workflow',
    'lifecycle',
    ['deployment', 'api', 'client'],
  ],
  'scripts/ci/restore-drill.mjs': ['workflow', 'restore', ['recovery']],
  'scripts/ci/upgrade-drill.mjs': [
    'workflow',
    'upgrade',
    ['deployment', 'recovery'],
  ],
  'app/server/scripts/verify_database_recovery.py': [
    'python',
    'recovery',
    ['recovery'],
  ],
  'app/server/scripts/verify_pytest_isolation.py': [
    'python',
    'isolation',
    ['testing'],
  ],
  'app/server/tests/test_pytest_isolation_script.py': [
    'pytest',
    'isolation',
    ['testing'],
  ],
  'app/server/tests/test_pytest_basetemp_probe.py': [
    'pytest',
    'isolation',
    ['testing'],
  ],
};
const frozenBenchmarks = new Set([
  'app/server/tests/automation_f7_mixed.py',
  'app/server/tests/automation_f7_runtime.py',
]);
const liveBrowser = new Set([
  'app/client/tests/e2e/live-stack.spec.ts',
  'app/client/tests/e2e/payment-allocation.spec.ts',
  'app/client/tests/e2e/login-form.spec.ts',
]);
const secondaryChecks = new Set([
  'app/client/tests/unit/icon-catalogue.test.ts',
  'app/client/tests/unit/record-action-button-icons.test.ts',
  'app/client/tests/unit/widget-label-width.test.ts',
]);

// These terms supplement the owning source imports for HTTP scenarios and
// browser fixtures, whose observable contract can span more than one owner.
const behavior = {
  identity:
    /\b(?:auth|authentication|login|identity|credential|password|session|invitation)\b/i,
  acl: /\b(?:acl|rbac|permissions?|access control|authorization|unauthorized|forbidden)\b/i,
  transactions:
    /\b(?:transactions?|database|locks?|locking|idempotency|concurrency|deadlock|atomicity|rollback|data integrity)\b/i,
  metadata: /\b(?:metadata|configuration|migrations?|schema|publication)\b/i,
  records: /\b(?:records?|relations?|queries|calendar|kanban|table)\b/i,
  fields: /\b(?:fields?|formulas?|calculation|options)\b/i,
  recovery: /\b(?:backup|restore|recovery|rollback|upgrade)\b/i,
  deployment: /\b(?:installation|deployments?)\b/i,
  files: /\b(?:attachments?|uploads?|storage|export|importing)\b/i,
  workflows: /\b(?:workflow|automation|tasks?|pipelines?|workers?|jobs?)\b/i,
  collaboration: /\b(?:collaboration|notifications?|subscriptions?)\b/i,
  integrations: /\b(?:integrations?|webhooks?)\b/i,
};
const critical = new Set([
  'identity',
  'acl',
  'transactions',
  'metadata',
  'recovery',
  'deployment',
  'testing',
  'ci',
]);

const clientModules = {
  auth: 'identity',
  identity: 'identity',
  automations: 'workflows',
  configuration: 'metadata',
  metadata: 'metadata',
  operations: 'deployment',
  collaboration: 'collaboration',
  fields: 'fields',
  options: 'fields',
  formulas: 'fields',
  records: 'records',
  relations: 'records',
  query: 'records',
  presentation: 'records',
  tasks: 'workflows',
  pipelines: 'workflows',
};

function coverage(path, source) {
  const areas = new Set();
  for (const [, module] of source.matchAll(
    /\b(?:from|import)\s+(mp_crm\.[\w.]+)/g,
  )) {
    const area = sourceArea(
      'app/server/src/' + module.replaceAll('.', '/') + '/',
    );
    if (area) areas.add(area);
  }
  if (
    /mp_crm\.core\.product_version\b|from ['"][^'"]*\/build\/app-version['"]/.test(
      source,
    )
  )
    areas.add('version');
  for (const [, module] of source.matchAll(
    /['"]@(?:core|platform)\/([\w-]+)\//g,
  )) {
    const area = clientModules[module];
    if (area) areas.add(area);
  }
  const scenarios = [
    path.split('/').at(-1),
    ...[
      ...source.matchAll(
        /(?:def (test_\w+)|(?:it|test|describe)(?:\.each\([^\n]*\))?\(\s*['"`]([^'"\n`]+))/g,
      ),
    ].map(([, python, js]) => python ?? js),
  ]
    .join(' ')
    .replaceAll(/[-_]/g, ' ');
  for (const [area, pattern] of Object.entries(behavior))
    if (pattern.test(scenarios)) areas.add(area);
  return areas;
}

export function classifyTest(path, source = '') {
  if (Object.hasOwn(operations, path)) {
    const [runner, operation, areas] = operations[path];
    return {
      runner,
      types: [
        'operational',
        ...(runner === 'bash' || operation === 'caddy' ? ['contract'] : []),
      ],
      priority: 'P0',
      areas,
      operation,
    };
  }
  if (frozenBenchmarks.has(path))
    return {
      runner: 'python',
      types: ['performance'],
      priority: 'P1',
      areas: ['workflows'],
      prerequisite:
        'F7 measurement requires its own frozen experiment artifact manifest.',
    };
  let runner, suite;
  const types = new Set();
  const areas = coverage(path, source);
  let operation;
  if (/^app\/server\/tests\/(?:.*\/)?(?:test_.+|.+_test)\.py$/.test(path)) {
    runner = 'pytest';
    suite = 'server';
    if (
      /pytest\.mark\.integration\b|MP_CRM_TEST_(?:DATABASE|REDIS)_URL/.test(
        source,
      )
    )
      types.add('integration');
  } else if (/^app\/client\/tests\/unit\/.+\.test\.ts$/.test(path)) {
    runner = 'vitest';
    suite = 'client';
  } else if (
    /^app\/client\/tests\/e2e\/.+\.(?:spec|test)\.[cm]?[jt]sx?$/.test(path)
  ) {
    runner = 'playwright';
    suite = 'browser';
    operation = liveBrowser.has(path) ? 'lifecycle' : 'browser-fixtures';
    types.add('e2e');
  } else if (
    /^(app\/client\/tests\/server|scripts\/ci)\/.+\.test\.mjs$/.test(path)
  ) {
    runner = 'node';
    suite = path.startsWith('scripts/') ? 'ci' : 'client';
    types.add('contract');
  } else return null;
  if (/(?:contract|parity)(?:[-_.]|$)/.test(path)) types.add('contract');
  if (
    /(?:^|[_-])(?:benchmark|performance|perf|scaling|sql_baseline)(?:[-_.]|$)/.test(
      path,
    )
  )
    types.add('performance');
  if (
    /from time import [^\n]*(?:perf_counter|process_time)/.test(source) &&
    /(?:workload|benchmark|baseline|sampling|SQL budget)/i.test(source)
  )
    types.add('performance');
  if (!types.size) types.add('unit');
  // Unknown coverage is critical until reviewed. A test remains reachable
  // through its runner's architectural boundary even when its name changes.
  const priority = secondaryChecks.has(path)
    ? 'P2'
    : !areas.size ||
        critical.has(suite) ||
        [...areas].some((area) => critical.has(area)) ||
        operation === 'lifecycle'
      ? 'P0'
      : 'P1';
  areas.add(suite);
  if (
    runner === 'pytest' &&
    /from mp_crm\.api\b|run_http_scenario/.test(source)
  )
    areas.add('api');
  if (runner === 'pytest' && /mp_crm\.workers\b/.test(source))
    areas.add('worker');
  return {
    runner,
    types: [...types],
    priority,
    areas: [...areas].sort(),
    ...(operation && { operation }),
  };
}

export function isTestCandidate(path) {
  return (
    /(?:^|\/)(?:test_.+|.+_test)\.(?:py|rs|go)$|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(
      path,
    ) ||
    /^deploy\/tests\/.+\.(?:sh|py|mjs)$|^app\/server\/scripts\/verify_.+\.py$|^scripts\/ci\/.+-drill\.mjs$/.test(
      path,
    ) ||
    Object.hasOwn(operations, path) ||
    frozenBenchmarks.has(path)
  );
}
