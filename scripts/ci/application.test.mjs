import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { hostedBrowserShards, partsFor } from './check-parts.mjs';
import { planChecks } from './test-selection.mjs';

test('the production target contains Go, the local calendar workspace, compiled React and Caddy', () => {
  const recipe = readFileSync('Dockerfile', 'utf8');
  assert.match(recipe, /FROM go-production AS production/);
  assert.match(recipe, /COPY mp-frontend\/patches\/\*\.patch patches\//);
  assert.match(
    readFileSync('mp-frontend/Dockerfile', 'utf8'),
    /COPY patches\/\*\.patch patches\//,
  );
  assert.match(recipe, /COPY mp-packages\/fullcalendar-gantt\/patches/);
  assert.match(recipe, /pnpm install --frozen-lockfile/);
  assert.match(
    recipe,
    /COPY --from=web-build .*\/dist\/ \/usr\/share\/mpcrm\/web\//,
  );
  assert.match(recipe, /COPY --from=caddy \/usr\/bin\/caddy/);
  const stack = readFileSync('deploy/go-production/compose.yaml', 'utf8');
  assert.equal(
    stack.split('image: ${MP_CRM_IMAGE_REPOSITORY}:${MP_CRM_IMAGE_TAG}')
      .length - 1,
    4,
  );
  assert.doesNotMatch(stack, /^volumes:|x-crm-image:/m);
  assert.equal(stack.match(/ports:/g)?.length, 1);
  assert.match(stack, /127\.0\.0\.1:/);
  assert.doesNotMatch(stack, /build:|target: development/);
  const caddy = readFileSync('deploy/go-production/Caddyfile', 'utf8');
  assert.match(caddy, /@api path \/api \/api\/\*/);
  assert.match(caddy, /reverse_proxy server:3200/);
  assert.match(caddy, /try_files \{path\} \/index.html/);
});

test('local Gantt and Go changes select their consumers, with a separate live sign-in check', () => {
  const ui = planChecks(['mp-packages/fullcalendar-gantt/styles.css']);
  assert.ok(ui.suites.includes('client'));
  assert.ok(
    ui.browser['browser-fixtures'].includes(
      'mp-frontend/e2e/workspace-calendar-gantt.spec.ts',
    ),
  );
  assert.ok(!ui.operations.includes('lifecycle'));
  const api = planChecks(['mp-backend/internal/api/v1/openapi.json'], {
    target: 'main',
  });
  assert.ok(api.suites.includes('server') && api.suites.includes('client'));
  assert.deepEqual(api.browser.lifecycle, [
    'mp-frontend/e2e/auth-live.spec.ts',
  ]);
  const parts = partsFor({ plan: api, browserShards: hostedBrowserShards });
  for (const part of [
    'go-core',
    'go-application',
    'go-postgres-4',
    'browser-6',
    'client',
    'runtime',
  ])
    assert.ok(parts.includes(part), part);
  assert.ok(
    !Object.values(api.files)
      .flat()
      .some((file) => file.startsWith('app/')),
  );
});
