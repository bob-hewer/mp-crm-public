import { spawn } from 'node:child_process';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { root } from './check-environment.mjs';

const shards = 6;
const pytestWeights = JSON.parse(
  readFileSync(new URL('./pytest-weights.json', import.meta.url), 'utf8'),
);

const browserWeights = JSON.parse(
  readFileSync(new URL('./browser-weights.json', import.meta.url), 'utf8'),
);

function distributeWeighted(files, weights, count) {
  if (!files.length) return [];

  const known = Object.values(weights).sort((a, b) => a - b);
  const fallback = known[Math.floor(known.length / 2)] ?? 1000;
  const weight = (file) => weights[file] ?? fallback;

  const ordered = [...files].sort(
    (a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0),
  );

  const buckets = Array.from({ length: Math.min(count, files.length) }, () => ({
    files: [],
    weight: 0,
  }));

  for (const file of ordered) {
    const bucket = buckets.reduce((best, candidate) =>
      candidate.weight < best.weight ? candidate : best,
    );
    bucket.files.push(file);
    bucket.weight += weight(file);
  }

  return buckets.map((bucket) => bucket.files);
}

export function distributePytest(files, weights = pytestWeights) {
  return distributeWeighted(files, weights, shards);
}

export function distributeBrowser(files, weights = browserWeights, count = 4) {
  return distributeWeighted(files, weights, count);
}

function browserAssignments({ plan, browserShards = 1 }) {
  if (!plan.operations.includes('browser-fixtures')) return [];

  if (![1, 4].includes(browserShards))
    throw new Error('Expected one local or four hosted browser shards');

  const files = plan.browser?.['browser-fixtures'];
  if (
    !Array.isArray(files) ||
    !files.length ||
    new Set(files).size !== files.length
  )
    throw new Error('Invalid mandatory browser selection');

  return distributeBrowser(files, browserWeights, browserShards).map(
    (files, index) => ({
      part: browserShards === 1 ? 'browser' : `browser-${index + 1}`,
      files,
    }),
  );
}

export function browserShardFiles(bundle, part) {
  const assignment = browserAssignments(bundle).find(
    (item) => item.part === part,
  );
  if (!assignment) throw new Error(`Unexpected browser group: ${part}`);
  return assignment.files;
}

export function isBrowserPart(part) {
  return part === 'browser' || /^browser-[1-4]$/.test(part);
}

export function partsFor(bundle) {
  const { plan, releaseSource } = bundle;
  const ops = plan.operations;
  const parts = ['contracts'];

  if (plan.suites.includes('client')) parts.push('client');
  parts.push(...browserAssignments(bundle).map(({ part }) => part));

  if (
    plan.suites.includes('server') ||
    ops.includes('isolation') ||
    ops.includes('recovery')
  )
    parts.push('server-checks');

  for (let i = 0; i < Math.min(shards, plan.files.pytest.length); i++)
    parts.push(`pytest-${i + 1}`);

  if (
    !releaseSource &&
    ops.some((op) => ['lifecycle', 'restore', 'upgrade'].includes(op))
  )
    parts.push('runtime');

  return parts;
}

export function shardFiles(plan, part) {
  const index = Number(part.slice('pytest-'.length)) - 1;
  return distributePytest(plan.files.pytest)[index] ?? [];
}

export const encodeBundle = (bundle) =>
  gzipSync(JSON.stringify(bundle)).toString('base64');

export const decodeBundle = (value) =>
  JSON.parse(gunzipSync(Buffer.from(value, 'base64')).toString('utf8'));

export function newReportDir() {
  const directory = join(root, '.runtime');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return mkdtempSync(join(directory, 'ci-'));
}

function duration(milliseconds) {
  const seconds = Math.floor(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

export function nativeProgress(part, text) {
  if (part.startsWith('pytest-')) {
    let percent = -1;
    for (const match of text.matchAll(
      /\[\s*(\d{1,3})%\]\s+(?:PASSED|FAILED|SKIPPED|ERROR|XFAIL|XPASS)\b|(?:PASSED|FAILED|SKIPPED|ERROR|XFAIL|XPASS)\s+\[\s*(\d{1,3})%\]/g,
    )) {
      percent = Math.max(percent, Number(match[1] ?? match[2]));
    }
    return percent >= 0 && percent <= 100 ? `${percent}% tests` : null;
  }

  if (isBrowserPart(part)) {
    const total = Number(
      /Running (\d+) tests? using \d+ workers?/.exec(text)?.[1],
    );
    if (!total) return null;

    const completed = new Set(
      [...text.matchAll(/^\s*[✓✘×✗-]\s+(\d+)\s+/gm)]
        .map((match) => Number(match[1]))
        .filter((index) => index > 0 && index <= total),
    );

    return `${Math.floor((completed.size * 100) / total)}% tests (${completed.size}/${total})`;
  }

  return null;
}

export async function runLocalParts(bundle, prepared) {
  const directory = newReportDir();
  const planFile = join(directory, 'plan.json');
  writeFileSync(planFile, JSON.stringify(bundle, null, 2), { mode: 0o600 });

  const parts = partsFor(bundle);
  // Local frontend tools share generated files. Keep them sequential.
  const queue = parts
    .filter((part) => part !== 'browser')
    .map((part) =>
      part === 'client' && parts.includes('browser')
        ? ['client', 'browser']
        : [part],
    );
  if (parts.includes('browser') && !parts.includes('client'))
    queue.push(['browser']);

  const requested = Number(process.env.MP_CRM_CI_JOBS ?? 4);
  if (!Number.isInteger(requested) || requested < 1)
    throw new Error('MP_CRM_CI_JOBS must be a positive integer');

  const jobs = Math.min(requested, queue.length);
  const results = [];
  const running = new Map();
  const started = performance.now();

  function heartbeat() {
    const passed = results.filter((result) => result.passed).length;
    const failed = results.length - passed;
    const waiting = parts.length - results.length - running.size;
    const filled = Math.floor((results.length * 20) / parts.length);
    const bar = '#'.repeat(filled) + '-'.repeat(20 - filled);

    console.info(
      `CI [${bar}] ${results.length}/${parts.length} groups | ` +
        `${duration(performance.now() - started)} | ` +
        `PASS ${passed} FAIL ${failed} RUN ${running.size} WAIT ${waiting}`,
    );

    for (const [part, state] of running) {
      let activity = 'log unavailable';

      try {
        const stats = statSync(state.log);
        activity = `last log ${duration(Math.max(0, Date.now() - stats.mtimeMs))} ago`;

        // Monitoring must not consume unbounded memory or fail a check.
        if (stats.size !== state.size && stats.size <= 2 * 1024 * 1024) {
          const text = readFileSync(state.log, 'utf8');
          state.progress = nativeProgress(part, text) ?? state.progress;
          state.size = stats.size;
        }
      } catch {
        // A missing or unreadable progress log is not a test failure.
      }

      console.info(
        `  RUN ${part} | ${duration(performance.now() - state.started)} | ` +
          `${state.progress ?? 'in progress'} | ${activity}`,
      );
    }
  }
  console.info(`Running ${parts.length} groups, concurrency ${jobs}`);
  console.info(`Reports: ${directory}`);

  async function runPart(part, state) {
    const report = join(directory, part);
    mkdirSync(report, { recursive: true, mode: 0o700 });
    const log = join(report, 'run.log');
    const fd = openSync(log, 'w', 0o600);
    console.info(`START ${part}: ${log}`);

    let child;
    try {
      child = spawn(
        process.execPath,
        ['scripts/ci/check.mjs', 'preflight-part', part, planFile],
        {
          cwd: root,
          env: {
            ...process.env,
            MP_CRM_CI_REPORT_ROOT: report,
            MP_CRM_CI_PREPARED_NODE: prepared.node,
            MP_CRM_CI_PREPARED_PYTHON: prepared.python,
            MP_CRM_CI_PYTEST_WORKERS:
              process.env.MP_CRM_CI_PYTEST_WORKERS ?? '2',
          },
          stdio: ['ignore', fd, fd],
        },
      );
    } finally {
      closeSync(fd);
    }

    return new Promise((done) => {
      child.once('error', (error) => console.error(part, error));
      child.once('close', (code, signal) => {
        const passed = code === 0;
        const durationMs = Math.round(performance.now() - state.started);
        console.info(
          `${passed ? 'PASS' : 'FAIL'} ${part}: ${log} (${duration(durationMs)})`,
        );
        done({ part, passed, code, signal, log, durationMs });
      });
    });
  }

  async function worker() {
    for (;;) {
      const group = queue.shift();
      if (!group) return;
      for (const part of group) {
        const state = {
          started: performance.now(),
          log: join(directory, part, 'run.log'),
        };
        running.set(part, state);
        try {
          results.push(await runPart(part, state));
        } catch (error) {
          console.error(part, error);
          results.push({
            part,
            passed: false,
            durationMs: Math.round(performance.now() - state.started),
          });
        } finally {
          running.delete(part);
        }
      }
    }
  }

  const timer = setInterval(heartbeat, 15_000);
  try {
    await Promise.all(Array.from({ length: jobs }, () => worker()));
  } finally {
    clearInterval(timer);
  }
  writeFileSync(
    join(directory, 'summary.json'),
    JSON.stringify(results, null, 2),
  );
  console.table(
    results.map(({ part, passed, durationMs }) => ({
      part,
      passed,
      duration: duration(durationMs),
    })),
  );
  console.info(`Total CI group time: ${duration(performance.now() - started)}`);
  console.info(`Reports retained: ${directory}`);

  if (results.some((result) => !result.passed))
    throw new Error('One or more preflight groups failed');
}
