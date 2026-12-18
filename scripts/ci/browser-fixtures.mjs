import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { browserFileFilters, verifyBrowserReport } from './browser-results.mjs';
import { root, run } from './check-environment.mjs';
import { inventory } from './test-selection.mjs';

const filters = process.argv.slice(2);
// Hosted workers have only the planned files and no Git metadata.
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
const parent = process.env.MP_CRM_BROWSER_REPORT_ROOT ?? tmpdir();
mkdirSync(parent, { recursive: true });
const reports = mkdtempSync(join(parent, 'mp-crm-browser-'));
const report = join(reports, 'browser-results.json');
const env = { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: report };
// The React Playwright config owns the temporary loopback Vite server.
delete env.PLAYWRIGHT_BASE_URL;
delete env.MPCRM_E2E_LOGIN;
delete env.MPCRM_E2E_PASSWORD;
run(
  process.execPath,
  [
    'node_modules/@playwright/test/cli.js',
    'test',
    '--forbid-only',
    // Share large specs between the two workers used for the timing data.
    // CPU-based defaults can overload a single Vite server on larger hosts.
    '--workers=2',
    '--fully-parallel',
    '--global-timeout=2400000',
    '--reporter=list,json',
    '--trace=retain-on-failure',
    '--output=' + join(reports, 'results'),
    ...browserFileFilters(selected),
  ],
  { cwd: join(root, 'mp-frontend'), env, minutes: 45 },
);
verifyBrowserReport(report, selected);
