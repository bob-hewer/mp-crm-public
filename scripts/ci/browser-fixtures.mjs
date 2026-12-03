import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loopbackPort } from './loopback-port.mjs';
import { inventory } from './test-selection.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const app = join(root, 'app');
const filters = process.argv.slice(2);
const files = inventory(root)
  .filter(
    ({ path, runner }) =>
      runner === 'playwright' &&
      !/\/(?:live-stack|login-form)\.spec\.ts$/.test(path),
  )
  .map(({ path }) => path.replace(/^app\//, ''))
  .filter(
    (path) =>
      !filters.length || filters.some((filter) => path.includes(filter)),
  );
if (!files.length)
  throw new Error('No browser fixture files match the requested filters');
const names = new Set(
  files.flatMap((file) =>
    [
      ...readFileSync(join(app, file), 'utf8').matchAll(
        /\bMP_CRM_[A-Z_]+_FIXTURE_URL\b/g,
      ),
    ].map(([name]) => name),
  ),
);
if (!names.size)
  throw new Error('Browser fixtures have no associated fixture URL');
const port = await loopbackPort();
const origin = `http://127.0.0.1:${port}`;
const environment = { ...process.env };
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
  console.info(`Running ${files.length} browser fixture files at ${origin}`);
  const result = spawnSync(
    process.execPath,
    [
      'node_modules/@playwright/test/cli.js',
      'test',
      '--config',
      'client/playwright.config.ts',
      ...files,
    ],
    { cwd: app, env: environment, stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  if (server.exitCode === null) server.kill();
  await stopped;
}
