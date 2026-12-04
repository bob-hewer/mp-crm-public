import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loopbackPort } from './loopback-port.mjs';
import { browserFileFilters, verifyBrowserReport } from './browser-results.mjs';
import { inventory } from './test-selection.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const app = join(root, 'app');
const filters = process.argv.slice(2);
// A preflight plan supplies exact repository paths so the browser container does
// not need the checkout's shared Git directory. Manual filters still use the inventory.
const selected =
  filters[0] === '--files'
    ? filters.slice(1)
    : inventory(root)
        .filter(({ operation }) => operation === 'browser-fixtures')
        .map(({ path }) => path)
        .filter(
          (path) =>
            !filters.length || filters.some((filter) => path.includes(filter)),
        );
const fileFilters = browserFileFilters(selected);
const names = new Set(
  selected.flatMap((file) =>
    [
      ...readFileSync(join(root, file), 'utf8').matchAll(
        /\bMP_CRM_[A-Z_]+_FIXTURE_URL\b/g,
      ),
    ].map(([name]) => name),
  ),
);
const port = await loopbackPort();
const origin = `http://127.0.0.1:${port}`;
const reports = mkdtempSync(
  join(process.env.MP_CRM_BROWSER_REPORT_ROOT ?? tmpdir(), 'mp-crm-browser-'),
);
const environment = {
  ...process.env,
  MP_CRM_BROWSER_FIXTURE_ORIGIN: origin,
  MP_CRM_BROWSER_REPORT_DIR: reports,
};
for (const name of names) environment[name] = origin;
// The record-exchange specs synthesize input when private samples are absent.
delete environment.MP_CRM_EXCHANGE_SAMPLE_DIR;
const server = spawn(
  process.execPath,
  [
    'node_modules/vite/bin/vite.js',
    '--config',
    'client/vite.config.ts',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--strictPort',
  ],
  { cwd: app, env: environment, stdio: 'inherit' },
);
const stopped = new Promise((done, reject) => {
  server.once('error', reject);
  server.once('close', done);
});
try {
  let ready = false;
  for (let attempt = 0; attempt < 120 && server.exitCode === null; attempt++) {
    try {
      ready = (
        await fetch(`${origin}/__client_health`, {
          signal: AbortSignal.timeout(1000),
        })
      ).ok;
    } catch {
      /* Wait for the fixture server to bind. */
    }
    if (ready) break;
    await setTimeout(250);
  }
  if (!ready)
    throw new Error(
      'Disposable browser fixture server failed its readiness probe',
    );
  console.info(`Running ${selected.length} browser fixture files at ${origin}`);
  const result = spawnSync(
    process.execPath,
    [
      'node_modules/@playwright/test/cli.js',
      'test',
      '--config',
      'client/playwright.config.ts',
      '--forbid-only',
      '--max-failures=6',
      '--global-timeout=2400000',
      ...fileFilters,
    ],
    { cwd: app, env: environment, stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
  if (result.status === 0) {
    verifyBrowserReport(join(reports, 'browser-results.json'), selected);
    rmSync(reports, { recursive: true });
  } else console.error(`Browser failure details: ${reports}`);
} finally {
  if (server.exitCode === null) server.kill();
  await stopped;
}
