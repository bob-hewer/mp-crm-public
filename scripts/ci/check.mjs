import { randomUUID } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  root,
  run,
  nodeTests,
  collectChecks,
  verifyReport,
  browserFixtures,
  executeRuntime,
} from './check-environment.mjs';
import { changedPaths, planChecks, releaseContext } from './test-selection.mjs';
import { verifyBrowserDiscovery } from './browser-results.mjs';
import { validatePreviousRelease } from './previous-release.mjs';
import { releaseCatalog, upgradeQualification } from './upgrade-drill.mjs';
import {
  partsFor,
  goGroups,
  hostedBrowserShards,
  browserShardFiles,
  isBrowserPart,
  encodeBundle,
  decodeBundle,
  newReportDir,
  runLocalParts,
} from './check-parts.mjs';

const server = join(root, 'mp-backend');
const args = process.argv.slice(2);
const client = (...argv) => run('pnpm', ['--dir', 'mp-frontend', ...argv]);
// Direct suite runs reuse installed modules. Validate their manifests as well
// as enforcing a frozen install when provisioning the preflight runners.
const verifyLock = [
  'install',
  '--frozen-lockfile',
  '--offline',
  '--lockfile-only',
];
const node = (...argv) => run(process.execPath, argv);
const docs = () => node('scripts/ci/check-docs.mjs');
const candidateVersion = () =>
  JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;

function serverFormat() {
  const files = run('gofmt', ['-l', '.'], { cwd: server, output: 'pipe' });
  if (files) throw new Error('Go formatting required: ' + files);
}

function repositoryFormat() {
  node(
    'node_modules/prettier/bin/prettier.cjs',
    '--check',
    'scripts/ci/*.mjs',
    '.github/workflows/*.yml',
    'deploy/go-production/*.yaml',
    'package.json',
    'mp-frontend/package.json',
  );
}

function ciStatic() {
  node('scripts/ci/validate-contracts.mjs');
  node('scripts/dev/phone-plans.mjs', '--versions');
  for (const dir of ['deploy', 'scripts/ci', 'scripts/dev']) {
    for (const entry of readdirSync(join(root, dir), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (entry.isFile() && entry.name.endsWith('.sh'))
        run('bash', ['-n', join(entry.parentPath, entry.name)]);
    }
  }
}

function suite(
  name,
  files = planChecks(undefined).files,
  directory = newReportDir(),
) {
  collectChecks((check) => {
    if (name === 'docs') check('Documentation', docs);
    else if (name === 'ci') {
      check('Repository lockfile', () => run('pnpm', verifyLock));
      check('Repository formatting', repositoryFormat);
      check('CI static checks', ciStatic);
      check('CI Node contracts', () =>
        nodeTests(files.node, join(directory, 'ci-node.xml')),
      );
      for (const path of files.python)
        check(path, () =>
          run('python3', [path.startsWith('deploy/') ? '-I' : '-B', path]),
        );
    } else if (name === 'server') {
      check('Go formatting', serverFormat);
      check('Go vet', () => run('go', ['vet', './...'], { cwd: server }));
      check('Go tests', () => run('go', ['test', './...'], { cwd: server }));
      check('Go build', () =>
        run(
          'go',
          ['build', '-mod=readonly', '-o', join(directory, 'mpcrm'), './cmd'],
          { cwd: server },
        ),
      );
    } else if (name === 'client') {
      check('React workspace lockfile', () => client(...verifyLock));
      check('TypeScript', () => client('typecheck'));
      check('Playwright inventory', () => {
        // Compare unfiltered native discovery even for a targeted change.
        // A successful shard alone cannot reveal an omitted test file.
        const report = join(directory, 'playwright-inventory.json');
        run(
          process.execPath,
          [
            'node_modules/@playwright/test/cli.js',
            'test',
            '--list',
            '--forbid-only',
            '--reporter=json',
          ],
          {
            cwd: join(root, 'mp-frontend'),
            env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: report },
          },
        );
        verifyBrowserDiscovery(
          JSON.parse(readFileSync(report, 'utf8')),
          planChecks(undefined).files.playwright,
        );
      });
      if (files.vitest.length)
        check('Vitest', () => {
          const report = join(directory, 'vitest.xml');
          const selection = files.vitest.map((path) =>
            path.slice('mp-frontend/'.length),
          );
          client(
            'test',
            '--allowOnly=false',
            '--reporter=default',
            '--reporter=junit',
            '--outputFile.junit=' + report,
            ...selection,
          );
          verifyReport(report, 'vitest', selection);
        });
      check('Vite build', () => client('build'));
    } else throw new Error(`Unknown suite: ${name}`);
  });
}

async function preflight(
  target,
  base,
  expand,
  { releaseSource = false, previous, purpose, planOnly = false } = {},
) {
  if (!['local', 'main', 'develop', 'release'].includes(target))
    throw new Error('Expected local, main, develop or release');
  const release =
    target === 'release'
      ? (() => {
          const version = candidateVersion();
          const cases = upgradeQualification(version, releaseCatalog());
          return {
            ...releaseContext(version, previous?.tag ?? null),
            requireUpgrade: cases.length > 0,
            skipUpgrade: cases.length === 0,
          };
        })()
      : {};
  const plan = planChecks(changedPaths(root, base), {
    target,
    base,
    expand,
    ...release,
    ...(purpose && { purpose }),
    root,
  });
  console.info(JSON.stringify(plan, null, 2));
  if (target === 'main' || target === 'develop') {
    const git = (...argv) => run('git', argv, { output: 'pipe' });
    const source =
      process.env.GITHUB_HEAD_REF || git('branch', '--show-current');
    node(
      'scripts/ci/branch-policy.mjs',
      target,
      source,
      git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`),
      git('rev-parse', 'HEAD'),
    );
  }
  const bundle = {
    plan,
    releaseSource,
    previous: previous ?? null,
    browserShards: planOnly ? hostedBrowserShards : 1,
  };

  if (planOnly) {
    if (!process.env.GITHUB_OUTPUT) return;
    writeFileSync(
      process.env.GITHUB_OUTPUT,
      `parts=${JSON.stringify(partsFor(bundle))}\n` +
        `plan=${encodeBundle(bundle)}\n` +
        `operations=${JSON.stringify(plan.operations)}\n` +
        `live_specs=${JSON.stringify(plan.browser.lifecycle)}\n`,
      { flag: 'a' },
    );
    return;
  }

  const parts = partsFor(bundle);
  function prepare(needed, action) {
    if (!needed) return 'unused';
    try {
      action();
      return 'ok';
    } catch (error) {
      console.error('Dependency preparation failed', error);
      return 'failed';
    }
  }

  const prepared = {
    node: prepare(
      parts.includes('client') ||
        parts.some(isBrowserPart) ||
        (!releaseSource && plan.operations.includes('lifecycle')),
      () => client('install', '--frozen-lockfile'),
    ),
  };

  await runLocalParts(bundle, prepared);
}

function executePart(bundle, part, directory) {
  const { plan } = bundle;
  const ops = plan.operations;

  if (!partsFor(bundle).includes(part))
    throw new Error(`Unexpected execution group: ${part}`);

  mkdirSync(directory, { recursive: true });

  collectChecks((check) => {
    const nodeReady = () =>
      check('Node dependencies', () => {
        const status = process.env.MP_CRM_CI_PREPARED_NODE;
        if (status === 'failed') throw new Error('Local Node setup failed');
        if (status !== 'ok') client('install', '--frozen-lockfile');
      });

    if (part === 'contracts') {
      if (plan.suites.includes('docs')) check('Documentation', docs);
      if (plan.suites.includes('ci')) {
        check('Repository dependencies', () =>
          run('pnpm', ['install', '--frozen-lockfile']),
        );
        check('CI contracts', () => suite('ci', plan.files, directory));
      }
    } else if (part === 'client') {
      if (nodeReady())
        check('Client', () => suite('client', plan.files, directory));
    } else if (isBrowserPart(part)) {
      if (nodeReady())
        check('Browser fixtures', () =>
          browserFixtures(
            browserShardFiles(bundle, part),
            join(directory, 'browser'),
          ),
        );
    } else if (goGroups().has(part)) {
      check(part, () =>
        run('bash', ['scripts/ci/test-go.sh', ...goGroups().get(part)], {
          minutes: 45,
        }),
      );
    } else if (part === 'runtime') {
      let selected = ops.filter((op) =>
        ['lifecycle', 'restore', 'upgrade'].includes(op),
      );
      if (selected.includes('lifecycle') && !nodeReady())
        selected = selected.filter((op) => op !== 'lifecycle');
      if (!selected.length) return;

      const image = 'mp-crm:preflight-' + randomUUID();
      if (
        check('Production image', () =>
          run('docker', [
            'build',
            '--target',
            'production',
            '--build-arg',
            'REVISION=' + run('git', ['rev-parse', 'HEAD'], { output: 'pipe' }),
            '--build-arg',
            'PRODUCT_VERSION=' + candidateVersion(),
            '-t',
            image,
            '.',
          ]),
        )
      ) {
        try {
          check('Runtime operations', () =>
            executeRuntime(selected, image, directory, plan.browser.lifecycle),
          );
        } finally {
          check('Image cleanup', () => run('docker', ['image', 'rm', image]));
        }
      }
    }
  });
}

async function cli() {
  switch (args[0]) {
    case 'setup':
      run('pnpm', ['install', '--frozen-lockfile']);
      client('install', '--frozen-lockfile');
      run('go', ['mod', 'download'], { cwd: server });
      run('go', ['mod', 'verify'], { cwd: server });
      break;
    case 'format':
      repositoryFormat();
      serverFormat();
      break;
    case 'static':
      run('go', ['vet', './...'], { cwd: server });
      client('typecheck');
      ciStatic();
      break;
    case 'test': {
      if (
        args
          .slice(1)
          .some(
            (value) => !['--critical', '--require-integration'].includes(value),
          )
      )
        throw new Error('Unknown test option');
      if (args.includes('--require-integration')) {
        for (const group of goGroups().values())
          run('bash', ['scripts/ci/test-go.sh', ...group], { minutes: 45 });
      } else suite('server');
      suite('client');
      suite('ci');
      break;
    }
    case 'suite':
      suite(args[1]);
      break;
    case 'affected':
      await preflight('local', args[1], args.includes('--expand'));
      break;
    case 'preflight': {
      const target = args[1] ?? 'main';
      if (
        args
          .slice(2)
          .some(
            (value) =>
              value.startsWith('--') &&
              !['--expand', '--plan-only'].includes(value),
          )
      )
        throw new Error('Unknown preflight option');
      const positional = args
        .slice(2)
        .filter((value) => !['--expand', '--plan-only'].includes(value));
      if (positional.length > 1)
        throw new Error('Expected at most one comparison revision');
      let previous;
      const releaseSource =
        target === 'release' && process.env.GITHUB_ACTIONS === 'true';
      if (target === 'release') {
        const output = run(
          process.execPath,
          ['scripts/ci/previous-release.mjs'],
          { output: 'pipe' },
        );
        previous = JSON.parse(output);
        if (previous !== null) validatePreviousRelease(previous);
        if (releaseSource)
          writeFileSync(
            process.env.GITHUB_OUTPUT,
            `previous=${JSON.stringify(previous)}\n`,
            { flag: 'a' },
          );
      }
      const base =
        target === 'release'
          ? previous?.commit
          : (positional[0] ?? `origin/${target === 'local' ? 'main' : target}`);
      await preflight(target, base, args.includes('--expand'), {
        planOnly: args.includes('--plan-only'),
        releaseSource,
        previous,
        purpose: target === 'release' && process.env.RELEASE_PURPOSE,
      });
      break;
    }
    case 'preflight-part': {
      const bundle = args[2]
        ? JSON.parse(readFileSync(args[2], 'utf8'))
        : decodeBundle(process.env.MP_CRM_CI_PLAN);
      const directory = resolve(
        process.env.MP_CRM_CI_REPORT_ROOT ?? newReportDir(),
      );
      executePart(bundle, args[1], directory);
      break;
    }
    case 'release-runtime': {
      const [image, sha] = args.slice(1);
      node('scripts/ci/release-artifact.mjs', 'verify', image, sha);
      const operations = JSON.parse(process.env.RELEASE_OPERATIONS);
      if (!operations.includes('lifecycle') || !operations.includes('restore'))
        throw new Error(
          'Release requires exact artifact lifecycle verification',
        );
      const previous = JSON.parse(process.env.PREVIOUS_RELEASE);
      if (previous !== null) validatePreviousRelease(previous);
      if (
        upgradeQualification(candidateVersion(), releaseCatalog()).length &&
        !operations.includes('upgrade')
      )
        throw new Error(
          'The requested release omits its required Compose transition matrix',
        );
      client('install', '--frozen-lockfile');
      const temp = mkdtempSync(join(tmpdir(), 'mp-crm-release-'));
      try {
        executeRuntime(
          operations,
          image,
          temp,
          JSON.parse(process.env.RELEASE_LIVE_SPECS),
          resolve(
            process.env.MP_CRM_TRANSITION_REPORT_ROOT ??
              join(temp, 'transitions'),
          ),
        );
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
      break;
    }
    default:
      throw new Error(
        'Expected format, static, test, suite, affected, preflight or release-runtime',
      );
  }
}
await cli();
