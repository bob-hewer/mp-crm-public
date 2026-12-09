import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { browserFileFilters, verifyBrowserReport } from './browser-results.mjs';
import { clearFixtureDeploymentState } from './deployment-transition-proof.mjs';
import { inventory } from './test-selection.mjs';
import { loopbackPort } from './loopback-port.mjs';
import {
  chromium,
  expect,
} from '../../app/node_modules/@playwright/test/index.mjs';

const [mode, image, option, ...files] = process.argv.slice(2);
assert.ok(['runtime', 'development'].includes(mode));
assert.ok(image);
assert.ok(
  option === undefined || option === '--files',
  'Expected --files followed by planned live browser specs',
);
const liveSpecs =
  option === '--files'
    ? files
    : inventory()
        .filter(
          (entry) =>
            entry.runner === 'playwright' && entry.operation === 'lifecycle',
        )
        .map((entry) => entry.path);
const liveFilters = browserFileFilters(liveSpecs);
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const project = `mp-crm-ci-${mode}-${randomUUID().slice(0, 8)}`;
mkdirSync('.runtime', { recursive: true });
const directory = mkdtempSync(resolve('.runtime/lifecycle-'));
const webPort = await loopbackPort();
const origin = `http://127.0.0.1:${webPort}`;
const password = randomUUID() + randomUUID();
const commandKey = () =>
  `v1.${Math.floor(Date.now() / 1000)}.${randomUUID().replaceAll('-', '')}`;
const databasePassword = 'p@ss:/#?% with space';
const settings = {
  COMPOSE_PROJECT_NAME: project,
  MP_CRM_IMAGE_REF: image,
  MP_CRM_ENV: 'development',
  DB_HOST: 'db',
  DB_PORT: '5432',
  DB_NAME: 'mp_crm_test',
  DB_USER: 'mp_crm_test',
  DB_PASSWORD: databasePassword,
  MP_CRM_URL: origin,
  MP_CRM_AUTH_COOKIE_NAME: `mp_crm_${project.slice(-8)}`,
  MP_CRM_CACHE_NAMESPACE: project,
  WEB_HOST: '127.0.0.1',
  WEB_PORT: String(webPort),
};
const file = resolve(directory, '.env');
writeFileSync(
  file,
  Object.entries(settings)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n'),
);
const args = [
  'compose',
  '--project-name',
  project,
  '--env-file',
  file,
  '-f',
  'compose.yaml',
];
if (mode === 'development') args.push('-f', 'compose.development.yaml');
const deployPath = resolve(directory, 'deploy');
const mountOverride = resolve(directory, 'deployment.json');
writeFileSync(
  mountOverride,
  JSON.stringify({
    services: {
      install: {
        volumes: [
          {
            type: 'bind',
            source: deployPath,
            target: '/data/deploy',
            bind: { create_host_path: true },
          },
        ],
      },
    },
  }),
);
args.push('-f', mountOverride);
function docker(command, input) {
  const result = spawnSync('docker', [...args, ...command], {
    input,
    encoding: 'utf8',
    stdio: input ? ['pipe', 'inherit', 'inherit'] : 'inherit',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `Compose command failed: ${command[0]}`);
}
function dockerOutput(command, { includeStderr = false } = {}) {
  const result = spawnSync('docker', [...args, ...command], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `Compose command failed: ${command[0]}`);
  return includeStderr ? result.stdout + result.stderr : result.stdout;
}
let browser;
let diagnosticPage;
let browserStep = 'bootstrap';
const browserErrors = [];
const configurationResponses = [];
const authenticationResponses = [];
const pendingBrowserRequests = new Set();
const browserNetworkErrors = [];
async function browserLogin(page, email) {
  diagnosticPage = page;
  await page.getByLabel(/Логин|Login/).fill(email);
  await page.getByLabel(/Пароль|Password/).fill(password);
  const authentication = page
    .waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/auth/login' &&
        response.request().method() === 'POST',
    )
    .then(
      (response) => ({ response }),
      (error) => ({ error }),
    );
  await page
    .getByRole('button', { name: /Войти|Sign in/, exact: true })
    .click();
  const outcome = await authentication;
  assert.ok(
    outcome.response,
    `The first sign-in click did not receive a POST /api/auth/login response: ${outcome.error?.message}`,
  );
  const response = outcome.response;
  authenticationResponses.push({
    step: browserStep,
    path: '/api/auth/login',
    status: response.status(),
  });
  assert.equal(response.status(), 200, 'Browser sign-in response');
  assert.equal(
    (await response.json()).authenticated,
    true,
    'Authenticated browser session',
  );
  await page.waitForURL((url) => !url.pathname.includes('/login'));
}

// Compose restarts the HTTP endpoint while synchronous commands block Node's
// event loop. Close the direct API connections before crossing that boundary.
const bootstrapHeaders = { Origin: origin, Connection: 'close' };
const setupStatus = async () => {
  const response = await fetch(`${origin}/api/auth/setup`, {
    headers: bootstrapHeaders,
  });
  assert.equal(response.status, 200, 'Initial administrator setup status');
  return (await response.json()).pending;
};
try {
  docker(['config', '--quiet']);
  docker(['up', '-d', '--wait', '--wait-timeout', '180']);
  assert.equal(
    await setupStatus(),
    true,
    'Fresh installation needs an administrator',
  );
  const setup = await fetch(`${origin}/api/auth/setup`, {
    method: 'POST',
    headers: { ...bootstrapHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'admin@ci.example.org',
      displayName: 'CI Administrator',
      password,
    }),
  });
  assert.equal(setup.status, 204, 'Register first administrator through HTTP');
  assert.equal(await setupStatus(), false, 'Registration closes after success');
  const login = await fetch(`${origin}/api/auth/login`, {
    method: 'POST',
    headers: { ...bootstrapHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@ci.example.org', password }),
  });
  assert.equal(login.status, 200, 'Clean bootstrap login');
  const session = await login.json();
  const cookie = login.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const headers = {
    ...bootstrapHeaders,
    Cookie: cookie,
    'X-CSRF-Token': session.csrfToken,
    'Content-Type': 'application/json',
  };
  const invitation = await fetch(`${origin}/api/iam/invitations`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      email: 'member@ci.example.org',
      values: { displayName: 'Persistent user' },
    }),
  });
  assert.equal(invitation.status, 201, 'Persistent user invitation');
  const grant = await invitation.json();
  const invitationToken = new URLSearchParams(
    new URL(grant.url).hash.slice(1),
  ).get('token');
  assert.ok(invitationToken, 'One-use invitation token');
  const accepted = await fetch(`${origin}/api/auth/invitations/accept`, {
    method: 'POST',
    headers: { ...bootstrapHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token: invitationToken,
      expectedVersion: grant.user.version,
      values: { displayName: 'Persistent user', username: 'member_ci' },
      password,
      passwordConfirmation: password,
    }),
  });
  assert.equal(accepted.status, 204, 'Invited user activation');
  const created = grant.user;
  const openapi = await fetch(`${origin}/api/openapi.json`, { headers });
  assert.equal(openapi.status, 200, 'Authenticated OpenAPI');
  assert.equal((await openapi.json()).info.version, version);
  docker([
    'exec',
    '-T',
    'app',
    'python',
    '-c',
    "from pathlib import Path; Path('/data/configuration/ci-sentinel').write_text('preserved')",
  ]);
  docker(['up', '-d', '--wait', '--wait-timeout', '180']);
  docker(['restart', 'app', 'worker', 'web']);
  docker(['up', '-d', '--wait', '--wait-timeout', '180']);
  browserStep = 'check administrator setup after restart';
  assert.equal(
    await setupStatus(),
    false,
    'Setup stays closed after same-image runs',
  );
  browserStep = 'verify persisted accounts after restart';
  // Retry this safe read while the API settles after restart.
  let persisted;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      persisted = await fetch(`${origin}/api/iam/users/${created.id}`, {
        headers,
      });
      if (persisted.status === 200) break;
    } catch (error) {
      if (attempt === 9) throw error;
    }
    await setTimeout(500);
  }
  assert.equal(persisted.status, 200, 'User survives restart');
  const originalAdmin = await fetch(`${origin}/api/auth/login`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@ci.example.org', password }),
  });
  assert.equal(originalAdmin.status, 200, 'Original admin survives reinstall');
  async function configuration(path, body) {
    const response = await fetch(`${origin}/api/admin/configuration/${path}`, {
      method: body ? 'POST' : 'GET',
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (response.status !== 200) console.error(await response.text());
    assert.equal(response.status, 200, `Icon fixture configuration ${path}`);
    return response.json();
  }
  const exported = await configuration('export');
  const berlinDate = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Europe/Berlin',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
    })
      .formatToParts(new Date())
      .map((part) => [part.type, part.value]),
  );
  const berlinYear = Number(berlinDate.year);
  const berlinMonth = Number(berlinDate.month);
  const browserDate = `${berlinYear}-${String(berlinMonth).padStart(2, '0')}-${String(berlinDate.day).padStart(2, '0')}`;
  const dstYear = berlinMonth <= 10 ? berlinYear : berlinYear + 1;
  const lastOctoberDay = new Date(Date.UTC(dstYear, 10, 0));
  const dstDate = `${dstYear}-10-${String(lastOctoberDay.getUTCDate() - lastOctoberDay.getUTCDay()).padStart(2, '0')}`;
  exported.bundle.entities.push({
    formatVersion: 2,
    key: 'IconProbe',
    titleField: 'name',
    persistence: 'physical',
    fields: {
      name: { type: 'short_text', required: true },
      birthday: { type: 'date' },
      endDate: { type: 'date' },
      status: {
        type: 'enum',
        defaultValue: 'todo',
        config: { options: ['todo', 'done'] },
      },
    },
    ui: {
      icon: 'air-balloon',
      recordViews: {
        kanban: {
          enabled: true,
          statusField: 'status',
          createInOptions: ['todo'],
        },
        calendar: {
          enabled: true,
          startField: 'birthday',
          endField: 'endDate',
          defaultView: 'month',
        },
      },
    },
  });
  exported.bundle.entities.push({
    formatVersion: 2,
    key: 'TimedProbe',
    titleField: 'name',
    persistence: 'physical',
    fields: {
      name: { type: 'short_text', required: true },
      startsAt: { type: 'datetime' },
      endsAt: { type: 'datetime' },
      elapsed: { type: 'duration' },
      allDay: { type: 'boolean', defaultValue: false },
    },
    ui: {
      icon: 'calendar',
      recordViews: {
        calendar: {
          enabled: true,
          startField: 'startsAt',
          endField: 'endsAt',
          durationField: 'elapsed',
          allDayField: 'allDay',
          defaultView: 'month',
        },
      },
    },
  });
  const plan = await configuration('plan', { bundle: exported.bundle });
  await configuration('publish', {
    bundle: exported.bundle,
    expectedRevision: plan.baseRevision,
    expectedSourceDigest: plan.sourceDigest,
  });
  const metadataResponse = await fetch(
    `${origin}/api/metadata/objects/IconProbe`,
    { headers },
  );
  assert.equal(metadataResponse.status, 200);
  const metadata = await metadataResponse.json();
  const timedMetadataResponse = await fetch(
    `${origin}/api/metadata/objects/TimedProbe`,
    { headers },
  );
  assert.equal(timedMetadataResponse.status, 200);
  const timedMetadata = await timedMetadataResponse.json();
  const dstEventResponse = await fetch(`${origin}/api/records/TimedProbe`, {
    method: 'POST',
    headers: { ...headers, 'Idempotency-Key': commandKey() },
    body: JSON.stringify({
      modelRevision: timedMetadata.modelRevision,
      values: {
        name: 'Berlin DST browser probe',
        startsAt: `${dstDate}T00:30:00Z`,
        elapsed: 7200,
      },
    }),
  });
  assert.equal(
    dstEventResponse.status,
    201,
    `DST browser calendar event: ${await dstEventResponse.clone().text()}`,
  );
  const dstEvent = await dstEventResponse.json();
  for (let index = 0; index < 20; index++) {
    const event = await fetch(`${origin}/api/records/IconProbe`, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': commandKey() },
      body: JSON.stringify({
        modelRevision: metadata.modelRevision,
        values: {
          name: `Calendar icon ${index}`,
          birthday: new Date().toISOString().slice(0, 10),
          endDate: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
        },
      }),
    });
    assert.equal(event.status, 201, 'Calendar icon fixture event');
  }
  const browserEventResponse = await fetch(`${origin}/api/records/IconProbe`, {
    method: 'POST',
    headers: { ...headers, 'Idempotency-Key': commandKey() },
    body: JSON.stringify({
      modelRevision: metadata.modelRevision,
      values: {
        name: 'Browser calendar probe',
        birthday: browserDate,
        endDate: browserDate,
      },
    }),
  });
  assert.equal(
    browserEventResponse.status,
    201,
    'Isolated browser calendar event',
  );
  const browserEvent = await browserEventResponse.json();
  docker([
    'exec',
    '-T',
    'app',
    'python',
    '-c',
    "from pathlib import Path; assert Path('/data/configuration/ci-sentinel').read_text() == 'preserved'",
  ]);
  docker(['exec', '-T', 'worker', 'mp-crm-worker', '--once']);
  const endpoint = process.env.PW_TEST_CONNECT_WS_ENDPOINT;
  browser = endpoint
    ? await chromium.connect(endpoint, { exposeNetwork: '<loopback>' })
    : await chromium.launch({
        headless: true,
        channel: process.env.MP_CRM_BROWSER_CHANNEL,
      });
  const page = await browser.newPage();
  const fieldCommands = [];
  page.on('websocket', (socket) => {
    socket.on('framesent', (frame) => {
      try {
        const command = JSON.parse(String(frame.payload));
        if (command.type?.startsWith('field.')) fieldCommands.push(command);
      } catch {
        // Ignore transport frames that do not contain a field command.
      }
    });
  });
  diagnosticPage = page;
  const errors = browserErrors;
  const external = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('response', (response) => {
    if (response.url().includes('/api/admin/configuration/')) {
      configurationResponses.push({
        path: new URL(response.url()).pathname,
        status: response.status(),
      });
      if (configurationResponses.length > 20) configurationResponses.shift();
    }
  });
  page.on('request', (request) => {
    pendingBrowserRequests.add(request.url());
    if (
      /^https?:/.test(request.url()) &&
      !request.url().startsWith(origin + '/')
    )
      external.push(request.url());
  });
  page.on('requestfinished', (request) =>
    pendingBrowserRequests.delete(request.url()),
  );
  page.on('requestfailed', (request) => {
    pendingBrowserRequests.delete(request.url());
    browserNetworkErrors.push({
      url: request.url(),
      failure: request.failure(),
    });
  });
  browserStep = 'administrator browser sign-in';
  await page.goto(`${origin}/login`, { timeout: 30000 });
  await browserLogin(page, 'admin@ci.example.org');
  await page.locator('#main-content').waitFor();
  await page
    .getByText(`v${version}${mode === 'development' ? '-dev' : ''}`, {
      exact: true,
    })
    .waitFor();
  browserStep = 'open API integrations page';
  const integrationsResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/iam/integrations' &&
      response.request().method() === 'GET',
  );
  await page.goto(`${origin}/settings/api`);
  assert.equal((await integrationsResponse).status(), 200);
  await page.locator('#main-content').waitFor();
  await page.getByRole('heading', { name: 'API', exact: true }).waitFor();
  browserStep = 'open IconProbe';
  await page.goto(`${origin}/records/IconProbe`);
  const settingsButton = page.getByRole('button', {
    name: 'Настройки представления',
    exact: true,
  });
  await settingsButton.waitFor();
  async function visibleGlyphs(selector) {
    await page.waitForFunction((selector) => {
      const elements = [...document.querySelectorAll(selector)];
      return (
        elements.length > 0 &&
        elements.every((element) => {
          const style = getComputedStyle(element);
          return (
            element.getBoundingClientRect().width > 0 &&
            (element.tagName.toLowerCase() === 'svg'
              ? element.querySelector('path, line, polyline, circle, rect') !==
                null
              : style.maskImage !== 'none' || style.webkitMaskImage !== 'none')
          );
        })
      );
    }, selector);
  }
  await visibleGlyphs('[aria-label="Настройки представления"] .iconify');
  browserStep = 'open initial view settings menu';
  await settingsButton.click();
  await page.getByRole('menu').waitFor();
  await visibleGlyphs('[role="menu"] .iconify');
  browserStep = 'open calendar settings menu';
  await page.goto(`${origin}/records/IconProbe?view=calendar`);
  await expect(
    page
      .locator('.records-split__list .record-view-switcher')
      .getByRole('button', { name: 'Календарь', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await settingsButton.click();
  browserStep = 'select calendar settings';
  await page.getByRole('menuitem', { name: 'Настройки календаря' }).click();
  const settingsDialog = page.getByRole('dialog', {
    name: 'Настройки представления',
  });
  browserStep = 'publish the calendar global visibility setting';
  await settingsDialog
    .getByRole('checkbox', { name: 'В глобальном календаре', exact: true })
    .check();
  const [publishResponse] = await Promise.all([
    page.waitForResponse((response) =>
      response.url().endsWith('/api/admin/configuration/resources'),
    ),
    settingsDialog.getByRole('button', { name: 'Сохранить' }).click(),
  ]);
  assert.equal(publishResponse.status(), 200, await publishResponse.text());
  const saved = await configuration('export');
  const savedEntity = saved.bundle.entities.find(
    (entity) => entity.key === 'IconProbe',
  );
  assert.equal(savedEntity.ui.globalCalendar, true);
  assert.equal(savedEntity.ui.recordViews.calendar.startField, 'birthday');
  assert.equal(savedEntity.ui.recordViews.calendar.endField, 'endDate');
  // Publishing returns before metadata invalidation and calendar re-rendering.
  // Wait for the updated view and its feed before interacting with overflow.
  await settingsDialog.waitFor({ state: 'hidden' });
  await page.getByRole('combobox', { name: 'Вид календаря' }).click();
  await page.getByRole('option', { name: 'Неделя', exact: true }).click();
  const publishedCalendar = page.locator('.crm-calendar[data-view="week"]');
  await publishedCalendar.locator('[aria-busy="false"]').waitFor();
  await publishedCalendar
    .getByRole('button', { name: /ещё/, exact: false })
    .first()
    .click();
  await page.locator('[role="dialog"][data-date]').waitFor();
  await visibleGlyphs('[role="dialog"][data-date] button svg.tabler-icon-x');
  browserStep = 'filter the entity icon palette';
  await page.goto(`${origin}/entity-manager/IconProbe`);
  await page.locator('#main-content').waitFor();
  const iconPicker = page.getByRole('button', { name: 'Иконка', exact: true });
  await iconPicker.waitFor();
  await iconPicker.click();
  await page.getByRole('button', { name: /air-balloon/ }).waitFor();
  await visibleGlyphs('.icon-picker__trigger svg');
  await page
    .getByRole('button', { name: 'Поиск иконок…', exact: true })
    .click();
  await page.getByPlaceholder('Поиск иконок…').fill('air-balloon');
  await visibleGlyphs('[title="air-balloon"] svg');
  await page.getByRole('button', { name: 'air-balloon', exact: true }).click();
  browserStep = 'publish a duration field';
  await page.getByRole('tab', { name: 'Поля' }).click();
  await page.getByRole('button', { name: 'Добавить поле' }).click();
  const fieldDialog = page.getByRole('dialog', { name: 'Новое поле' });
  const durationLabel = 'Длительность';
  await fieldDialog
    .getByRole('textbox', { name: 'Название', exact: true })
    .fill(durationLabel);
  await fieldDialog
    .getByRole('textbox', { name: 'Ключ', exact: true })
    .fill('elapsed');
  await fieldDialog.getByRole('combobox', { name: 'Тип', exact: true }).click();
  await page
    .getByRole('option', { name: 'Продолжительность', exact: true })
    .click();
  const [fieldPublish] = await Promise.all([
    page.waitForResponse((response) =>
      response.url().endsWith('/api/admin/configuration/resources'),
    ),
    fieldDialog.getByRole('button', { name: 'Сохранить' }).click(),
  ]);
  assert.equal(fieldPublish.status(), 200, await fieldPublish.text());
  const withDuration = await fetch(`${origin}/api/metadata/objects/IconProbe`, {
    headers,
  });
  assert.equal(withDuration.status, 200);
  assert.equal(
    (await withDuration.json()).fields.find((field) => field.key === 'elapsed')
      ?.type,
    'duration',
  );
  const role = await fetch(`${origin}/api/iam/roles`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ values: { name: 'Duration editor' } }),
  });
  assert.equal(role.status, 201);
  const roleId = (await role.json()).id;
  const rolePath = `${origin}/api/iam/roles/${roleId}/permissions`;
  const roleState = await (await fetch(rolePath, { headers })).json();
  const granted = await fetch(rolePath, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      expectedPolicyRevision: roleState.policyRevision,
      permissions: [
        { objectKey: '$admin.crm', action: 'read', scope: 'all' },
        ...['read', 'create', 'update'].map((action) => ({
          objectKey: 'IconProbe',
          action,
          scope: 'all',
        })),
        { objectKey: 'TimedProbe', action: 'read', scope: 'all' },
      ],
    }),
  });
  assert.equal(granted.status, 200);
  const bindingPath = `${origin}/api/iam/users/${created.id}/roles`;
  const bindingState = await (await fetch(bindingPath, { headers })).json();
  const bound = await fetch(`${bindingPath}/${roleId}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      expectedPolicyRevision: bindingState.policyRevision,
      enabled: true,
    }),
  });
  assert.equal(bound.status, 200);
  const memberLogin = await fetch(`${origin}/api/auth/login`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'member@ci.example.org', password }),
  });
  assert.equal(memberLogin.status, 200);
  const memberSession = await memberLogin.json();
  const memberCookie = memberLogin.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const memberHeaders = {
    Origin: origin,
    Cookie: memberCookie,
    'X-CSRF-Token': memberSession.csrfToken,
    'Content-Type': 'application/json',
  };
  const currentPreferences = await fetch(`${origin}/api/ui/preferences`, {
    headers: memberHeaders,
  });
  assert.equal(currentPreferences.status, 200);
  const preferences = await currentPreferences.json();
  const berlinPreference = await fetch(`${origin}/api/ui/preferences`, {
    method: 'PUT',
    headers: memberHeaders,
    body: JSON.stringify({
      expectedVersion: preferences.version,
      values: { timeZone: 'Europe/Berlin' },
    }),
  });
  assert.equal(berlinPreference.status, 200);
  const memberPage = await browser.newPage({ timezoneId: 'Europe/Berlin' });
  diagnosticPage = memberPage;
  memberPage.on('pageerror', (error) => browserErrors.push(error.message));
  browserStep = 'sign in as duration editor';
  const memberFrames = [];
  const memberRecordFrames = [];
  memberPage.on('websocket', (socket) => {
    socket.on('framereceived', (frame) => {
      try {
        const message = JSON.parse(String(frame.payload));
        memberFrames.push(message.type);
        if (message.type === 'records.changed')
          memberRecordFrames.push(message);
      } catch {
        memberFrames.push('invalid');
      }
    });
  });
  await memberPage.goto(`${origin}/login`);
  await browserLogin(memberPage, 'member@ci.example.org');
  await memberPage.goto(`${origin}/records/IconProbe`);
  browserStep = 'open record creation panel';
  await memberPage
    .getByRole('button', { name: 'Создать', exact: true })
    .click();
  const creationPanel = memberPage.getByRole('complementary', {
    name: 'IconProbe',
    exact: true,
  });
  await creationPanel
    .getByRole('textbox', { name: 'name' })
    .fill('Duration check');
  browserStep = 'enter duration in creation panel';
  await creationPanel
    .getByRole('button', { name: 'Подробности', exact: true })
    .click();
  const durationInput = creationPanel.getByRole('group', {
    name: durationLabel,
    exact: true,
  });
  // InputTime segments accept keyboard digits, rather than textbox fill events.
  const hours = durationInput.locator('[data-segment="hour"]');
  const minutes = durationInput.locator('[data-segment="minute"]');
  await hours.press('1');
  await minutes.press('2');
  await minutes.press('3');
  await durationInput.locator('[data-segment="second"]').press('0');
  assert.equal(await hours.getAttribute('aria-valuenow'), '1');
  assert.equal(await minutes.getAttribute('aria-valuenow'), '23');
  const recordCreated = memberPage.waitForResponse(
    (response) =>
      response.url().endsWith('/api/records/IconProbe') &&
      response.request().method() === 'POST',
  );
  browserStep = 'submit created duration record';
  await creationPanel
    .getByRole('button', { name: 'Сохранить', exact: true })
    .click();
  const recordResponse = await recordCreated;
  assert.equal(recordResponse.status(), 201);
  const durationRecord = await recordResponse.json();
  assert.equal(durationRecord.values.elapsed, 4980);
  browserStep = 'verify saved duration in full card';
  await memberPage.goto(`${origin}/records/IconProbe/${durationRecord.id}`);
  const savedCard = memberPage
    .getByRole('complementary', { name: 'Карточка записи' })
    .locator('.record-card-host');
  const durationSection = savedCard.getByRole('button', {
    name: 'Подробности',
    exact: true,
  });
  await durationSection.waitFor();
  if ((await durationSection.getAttribute('aria-expanded')) === 'false')
    await durationSection.click();
  await savedCard
    .getByRole('textbox', { name: durationLabel, exact: true })
    .click();
  const savedDuration = savedCard.getByRole('group', {
    name: durationLabel,
    exact: true,
  });
  await savedDuration.waitFor();
  assert.equal(
    await savedDuration.locator('[data-segment="hour"]').textContent(),
    '01',
  );
  assert.equal(
    await savedDuration.locator('[data-segment="minute"]').textContent(),
    '23',
  );
  browserStep = 'open the table search after its first query';
  const [tableLoaded] = await Promise.all([
    memberPage.waitForResponse(
      (response) =>
        response.url().endsWith('/api/views/IconProbe/table/query') &&
        response.status() === 200,
    ),
    memberPage.goto(`${origin}/records/IconProbe?view=table`),
  ]);
  await tableLoaded.finished();
  const tableToolbar = memberPage.locator(
    '.records-split__list .records-workspace-toolbar',
  );
  await tableToolbar
    .getByRole('button', { name: 'Поиск', exact: true })
    .click();
  const search = tableToolbar.getByRole('searchbox', {
    name: 'Поиск',
    exact: true,
  });
  await search.fill('Duration check');
  await memberPage.evaluate(() => {
    window.__viewSwitchMarker = true;
  });
  await memberPage
    .locator('.records-split__list .record-view-switcher')
    .getByRole('button', { name: 'Канбан', exact: true })
    .click();
  await memberPage.waitForURL(/view=kanban/);
  await memberPage
    .locator('.records-split__list .record-view-switcher')
    .getByRole('button', { name: 'Календарь', exact: true })
    .click();
  await memberPage.waitForURL(/view=calendar/);
  assert.equal(await search.inputValue(), 'Duration check');
  assert.equal(
    await memberPage.evaluate(() => window.__viewSwitchMarker),
    true,
  );
  await memberPage.goBack();
  await memberPage.waitForURL(/view=kanban/);
  await expect(
    memberPage
      .locator('.records-split__list .record-view-switcher')
      .getByRole('button', { name: 'Канбан', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await memberPage.goForward();
  await memberPage.waitForURL(/view=calendar/);
  await search.fill('Browser calendar probe');
  const calendarEvent = memberPage
    .locator('.calendar-event')
    .filter({ hasText: 'Browser calendar probe' });
  async function selectCalendarMode(label) {
    await memberPage.getByRole('combobox', { name: 'Вид календаря' }).click();
    await memberPage.getByRole('option', { name: label, exact: true }).click();
    await calendarEvent.first().waitFor();
  }
  await calendarEvent.first().waitFor();
  assert.equal(
    await memberPage
      .locator('.crm-calendar')
      .evaluate((element) => getComputedStyle(element).pointerEvents),
    'auto',
    'Calendar accepts pointer input before mode changes',
  );
  for (const modeLabel of ['День', 'Расписание', 'Месяц', 'Неделя']) {
    await selectCalendarMode(modeLabel);
  }
  await selectCalendarMode('Месяц');
  await memberPage.keyboard.press('Escape');
  await memberPage.waitForFunction(
    () =>
      getComputedStyle(document.querySelector('.crm-calendar'))
        .pointerEvents === 'auto',
    undefined,
    { timeout: 5000 },
  );
  const editMetadata = await memberPage.evaluate(async () =>
    (await fetch('/api/metadata/objects/IconProbe')).json(),
  );
  assert.equal(
    editMetadata.actions.update,
    true,
    'Calendar editor has update permission',
  );
  assert.equal(
    editMetadata.fields.find((field) => field.key === 'birthday')?.uiEditable,
    true,
    'Calendar start field is editable',
  );
  assert.equal(
    editMetadata.fields.find((field) => field.key === 'endDate')?.uiEditable,
    true,
    'Calendar end field is editable',
  );
  const nextDay = new Date(Date.parse(`${browserDate}T00:00:00Z`) + 86400000)
    .toISOString()
    .slice(0, 10);
  const targetDate = new Date(
    Date.parse(`${browserDate}T00:00:00Z`) +
      (nextDay.slice(0, 7) === browserDate.slice(0, 7) ? 1 : -1) * 86400000,
  )
    .toISOString()
    .slice(0, 10);
  await memberPage.route('**/reschedule', (route) =>
    route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({
        error: { code: 'CONFLICT', message: 'Stale record version' },
      }),
    }),
  );
  const sourceBox = await calendarEvent.first().boundingBox();
  const targetBox = await memberPage
    .locator(`[data-date="${targetDate}"]`)
    .first()
    .boundingBox();
  assert.ok(sourceBox && targetBox, 'Calendar drag cells are visible');
  const sourceX = sourceBox.x + sourceBox.width / 2;
  const sourceY = sourceBox.y + sourceBox.height / 2;
  const targetX = targetBox.x + targetBox.width / 2;
  const targetY = targetBox.y + targetBox.height / 2;
  const pointerTargets = await memberPage.evaluate(
    ({ sourceX, sourceY, targetX, targetY }) => {
      const source = document.elementFromPoint(sourceX, sourceY);
      const target = document.elementFromPoint(targetX, targetY);
      return {
        source: source?.closest('.calendar-event')?.getAttribute('role'),
        target: target?.closest('[data-date]')?.getAttribute('data-date'),
      };
    },
    { sourceX, sourceY, targetX, targetY },
  );
  assert.equal(pointerTargets.source, 'button', JSON.stringify(pointerTargets));
  assert.equal(
    pointerTargets.target,
    targetDate,
    JSON.stringify(pointerTargets),
  );
  await Promise.all([
    memberPage.waitForRequest((request) =>
      request.url().endsWith(`/calendar/${browserEvent.id}/reschedule`),
    ),
    (async () => {
      await memberPage.mouse.move(sourceX, sourceY);
      await memberPage.mouse.down();
      await memberPage.mouse.move(sourceX + 12, sourceY + 4, { steps: 5 });
      await memberPage.mouse.move(targetX, targetY, { steps: 20 });
      await memberPage.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          ),
      );
      await memberPage.mouse.up();
    })(),
  ]);
  await memberPage.waitForFunction((date) => {
    const event = [...document.querySelectorAll('.calendar-event')].find(
      (item) => item.textContent?.includes('Browser calendar probe'),
    );
    return event?.closest('[data-date]')?.getAttribute('data-date') === date;
  }, browserDate);
  await memberPage.unroute('**/reschedule');
  const openedCalendarRecord = memberPage.waitForResponse(
    (response) =>
      new URL(response.url()).pathname ===
        `/api/records/IconProbe/${browserEvent.id}` &&
      response.request().method() === 'GET',
  );
  await calendarEvent.first().click();
  assert.equal((await openedCalendarRecord).status(), 200);
  const calendarCard = memberPage.getByRole('dialog', {
    name: 'IconProbe',
    exact: true,
  });
  await calendarCard.waitFor();
  await expect(
    calendarCard.getByRole('textbox', { name: 'name', exact: true }),
  ).toHaveValue('Browser calendar probe');
  await memberPage.goto(`${origin}/records/IconProbe?view=calendar`);
  await memberPage
    .locator('.records-split__list .record-view-switcher')
    .getByRole('button', { name: 'Календарь', exact: true })
    .waitFor();
  await memberPage.setViewportSize({ width: 390, height: 844 });
  browserStep = 'mobile view-switcher fits viewport';
  await memberPage.waitForFunction(() => {
    const buttons = [
      ...document.querySelectorAll(
        '.records-split__list .record-view-switcher button',
      ),
    ];
    return (
      buttons.length === 3 &&
      buttons.every((button) => {
        const bounds = button.getBoundingClientRect();
        return bounds.left >= 0 && bounds.right <= window.innerWidth;
      })
    );
  });
  browserStep = 'disable calendar and observe live metadata update';
  const stale = await configuration('export');
  const staleEntity = stale.bundle.entities.find(
    (entity) => entity.key === 'IconProbe',
  );
  staleEntity.ui.recordViews.calendar = { enabled: false };
  staleEntity.ui.globalCalendar = false;
  const stalePlan = await configuration('plan', { bundle: stale.bundle });
  const stalePublished = await configuration('publish', {
    bundle: stale.bundle,
    expectedRevision: stalePlan.baseRevision,
    expectedSourceDigest: stalePlan.sourceDigest,
  });
  assert.equal(stalePublished.changed, true);
  const currentMetadata = await fetch(
    `${origin}/api/metadata/objects/IconProbe`,
    { headers },
  );
  assert.equal(
    (await currentMetadata.json()).ui.recordViews.calendar.enabled,
    false,
  );
  try {
    await memberPage
      .locator('.records-split__list .record-view-switcher')
      .getByRole('button', { name: 'Календарь', exact: true })
      .waitFor({ state: 'detached', timeout: 5000 });
  } catch (error) {
    console.error(
      'Member live frames after metadata publication:',
      memberFrames,
    );
    throw error;
  }
  assert.ok(
    memberFrames.includes('metadata.changed'),
    'WebSocket delivered metadata invalidation',
  );
  assert.equal(
    await memberPage
      .locator('.records-split__list .record-view-switcher')
      .getByRole('button', { name: 'Таблица', exact: true })
      .getAttribute('aria-pressed'),
    'true',
  );
  await memberPage.goto(`${origin}/records/IconProbe?view=calendar`);
  assert.equal(
    await memberPage
      .locator('.records-split__list .record-view-switcher')
      .getByRole('button', { name: 'Таблица', exact: true })
      .getAttribute('aria-pressed'),
    'true',
  );
  await memberPage.setViewportSize({ width: 1280, height: 720 });
  await memberPage.goto(`${origin}/records/TimedProbe?view=calendar`);
  await memberPage
    .locator('.records-split__list .record-view-switcher')
    .getByRole('button', { name: 'Календарь', exact: true })
    .waitFor();
  const timedMemberMetadata = await memberPage.evaluate(async () =>
    (await fetch('/api/metadata/objects/TimedProbe')).json(),
  );
  assert.equal(timedMemberMetadata.actions.update, false);
  for (
    let step = 0;
    step < (dstYear - berlinYear) * 12 + 10 - berlinMonth;
    step++
  ) {
    await memberPage.getByRole('button', { name: 'Следующий период' }).click();
  }
  const dstCalendarEvent = memberPage
    .locator('.calendar-event--timed')
    .filter({ hasText: 'Berlin DST browser probe' });
  await dstCalendarEvent.first().waitFor();
  const dstTimeText = await dstCalendarEvent
    .first()
    .locator('.calendar-event-time')
    .innerText();
  assert.match(dstTimeText, /02:30/);
  assert.match(dstTimeText, /03:30/);
  await memberPage.waitForFunction(
    () =>
      getComputedStyle(document.querySelector('.crm-calendar'))
        .pointerEvents === 'auto',
  );
  const readOnlyMutations = [];
  const watchReadOnlyRequests = (request) => {
    if (
      request.url().includes('/calendar/') &&
      request.url().endsWith('/reschedule')
    )
      readOnlyMutations.push(request.url());
  };
  memberPage.on('request', watchReadOnlyRequests);
  const readOnlySource = await dstCalendarEvent.first().boundingBox();
  const previousDstDate = new Date(
    Date.parse(`${dstDate}T00:00:00Z`) - 86400000,
  )
    .toISOString()
    .slice(0, 10);
  const readOnlyTarget = await memberPage
    .locator(`[data-date="${previousDstDate}"]`)
    .first()
    .boundingBox();
  assert.ok(readOnlySource && readOnlyTarget);
  await memberPage.mouse.move(
    readOnlySource.x + readOnlySource.width / 2,
    readOnlySource.y + readOnlySource.height / 2,
  );
  await memberPage.mouse.down();
  await memberPage.mouse.move(
    readOnlyTarget.x + readOnlyTarget.width / 2,
    readOnlyTarget.y + readOnlyTarget.height / 2,
    { steps: 20 },
  );
  await memberPage.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  await memberPage.mouse.up();
  memberPage.off('request', watchReadOnlyRequests);
  assert.deepEqual(
    readOnlyMutations,
    [],
    'Read-only calendar event cannot be rescheduled',
  );
  assert.equal(
    await dstCalendarEvent
      .first()
      .evaluate((element) =>
        element.closest('[data-date]')?.getAttribute('data-date'),
      ),
    dstDate,
  );
  const liveBundle = await configuration('export');
  const liveIcon = liveBundle.bundle.entities.find(
    (entity) => entity.key === 'IconProbe',
  );
  const liveTimed = liveBundle.bundle.entities.find(
    (entity) => entity.key === 'TimedProbe',
  );
  liveIcon.fields.timedProbe = { type: 'relation' };
  liveIcon.relations = {
    ...(liveIcon.relations ?? {}),
    timedProbe: {
      kind: 'many_to_one',
      sourceField: 'timedProbe',
      target: 'TimedProbe',
      targetField: 'iconProbes',
    },
  };
  liveTimed.fields.iconProbes = { type: 'relation_many' };
  const livePlan = await configuration('plan', { bundle: liveBundle.bundle });
  await configuration('publish', {
    bundle: liveBundle.bundle,
    expectedRevision: livePlan.baseRevision,
    expectedSourceDigest: livePlan.sourceDigest,
  });
  const connectedBefore = memberFrames.filter(
    (type) => type === 'connected',
  ).length;
  await memberPage.goto(`${origin}/records/TimedProbe?view=table`);
  await memberPage.locator('#main-content').waitFor();
  await memberPage.getByText('Berlin DST browser probe').first().waitFor();
  for (let attempt = 0; attempt < 50; attempt++) {
    if (
      memberFrames.filter((type) => type === 'connected').length >
      connectedBefore
    )
      break;
    await setTimeout(100);
  }
  assert.ok(
    memberFrames.filter((type) => type === 'connected').length >
      connectedBefore,
    'Member browser reconnected to live updates',
  );
  const sourcePage = await browser.newPage();
  const sourceFrames = [];
  sourcePage.on('websocket', (socket) => {
    socket.on('framereceived', (frame) => {
      try {
        sourceFrames.push(JSON.parse(String(frame.payload)).type);
      } catch {
        sourceFrames.push('invalid');
      }
    });
  });
  browserStep = 'second member browser sign-in';
  await sourcePage.goto(`${origin}/login`);
  await browserLogin(sourcePage, 'member@ci.example.org');
  browserStep = 'verify second browser live connection';
  const initialSource = sourcePage.waitForResponse(
    (response) =>
      response.url().endsWith('/api/views/IconProbe/table/query') &&
      response.request().method() === 'POST',
  );
  await sourcePage.goto(`${origin}/records/IconProbe?view=table`);
  assert.equal((await initialSource).status(), 200);
  for (let attempt = 0; attempt < 50; attempt++) {
    if (sourceFrames.includes('connected')) break;
    await setTimeout(100);
  }
  assert.ok(
    sourceFrames.includes('connected'),
    'Second browser live connection',
  );
  const anchorResponse = await fetch(
    `${origin}/api/records/IconProbe/${browserEvent.id}`,
    { headers },
  );
  assert.equal(anchorResponse.status, 200);
  const anchor = await anchorResponse.json();
  const frameCount = memberRecordFrames.length;
  const targetRefresh = memberPage.waitForResponse(
    (response) =>
      response.url().endsWith('/api/views/TimedProbe/table/query') &&
      response.request().method() === 'POST',
  );
  const sourceRefresh = sourcePage.waitForResponse(
    (response) =>
      response.url().endsWith('/api/views/IconProbe/table/query') &&
      response.request().method() === 'POST',
  );
  const linked = await fetch(
    `${origin}/api/relations/IconProbe/timedProbe/link`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        anchor: { objectKey: 'IconProbe', recordId: browserEvent.id },
        target: { objectKey: 'TimedProbe', recordId: dstEvent.id },
        expectedVersion: anchor.version,
        modelRevision: anchor.modelRevision,
        direction: 'forward',
      }),
    },
  );
  assert.equal(linked.status, 200, await linked.text());
  assert.equal((await targetRefresh).status(), 200);
  assert.equal((await sourceRefresh).status(), 200);
  for (let attempt = 0; attempt < 50; attempt++) {
    if (memberRecordFrames.length > frameCount) break;
    await setTimeout(100);
  }
  const crossObjectFrame = memberRecordFrames
    .slice(frameCount)
    .find(
      (frame) =>
        frame.records?.IconProbe?.includes(browserEvent.id) &&
        frame.records?.TimedProbe?.includes(dstEvent.id),
    );
  if (!crossObjectFrame)
    console.error(
      'Cross-object live frames:',
      memberRecordFrames.slice(frameCount),
      memberFrames.slice(-12),
    );
  assert.ok(
    crossObjectFrame,
    'One relation command invalidates both object views',
  );
  browserStep = 'single relation idle display and own editing participation';
  diagnosticPage = page;
  await page.goto(`${origin}/records/IconProbe/${browserEvent.id}`);
  // The loading skeleton also exposes section controls. Open the loaded card so
  // a cold reload cannot discard the expanded state together with its skeleton.
  const relationCard = page
    .getByRole('complementary', { name: 'Карточка записи' })
    .locator('.record-card-host');
  await relationCard
    .getByRole('button', { name: 'Подробности', exact: true })
    .click();
  const singleRelation = relationCard.locator('[data-field-key="timedProbe"]');
  const relationInput = singleRelation.getByRole('combobox');
  await expect(relationInput).toHaveValue('Berlin DST browser probe');
  await expect(
    singleRelation.locator('[data-collection-addition]'),
  ).toHaveCount(0);
  const commandsForSingle = (type) =>
    fieldCommands.filter(
      (command) =>
        command.type === type &&
        command.address?.objectKey === 'IconProbe' &&
        command.address?.recordId === browserEvent.id &&
        command.address?.fieldKey === 'timedProbe',
    );
  assert.equal(
    commandsForSingle('field.begin').length,
    0,
    'Viewing does not begin editing',
  );
  const unintendedRelationWrites = [];
  const watchRelationWrites = (request) => {
    if (
      new URL(request.url()).pathname ===
        `/api/records/IconProbe/${browserEvent.id}` &&
      request.method() === 'PATCH'
    )
      unintendedRelationWrites.push(request.method());
  };
  page.on('request', watchRelationWrites);
  for (let attempt = 0; attempt < 3; attempt++) {
    await relationInput.click();
    await expect
      .poll(() => commandsForSingle('field.begin').length)
      .toBe(attempt + 1);
    // A real outside click dismisses the combobox popover as well as blurring its input.
    await relationCard
      .getByRole('textbox', { name: 'name', exact: true })
      .first()
      .click();
    await expect
      .poll(() => commandsForSingle('field.end').length)
      .toBe(attempt + 1);
    assert.equal(
      await page.getByText(/^Это поле редактирует /).count(),
      0,
      'Ending our own editing must not report another editor',
    );
  }
  assert.equal(commandsForSingle('field.begin').length, 3);
  assert.equal(commandsForSingle('field.end').length, 3);
  assert.deepEqual(
    unintendedRelationWrites,
    [],
    'Focus/blur does not change a relation',
  );
  page.off('request', watchRelationWrites);
  browserStep =
    'clear single relation, save and reload without a cancellation error';
  const clearRelation = singleRelation.getByRole('button', {
    name: 'Убрать связь: Berlin DST browser probe',
    exact: true,
  });
  await expect(clearRelation).toBeVisible();
  const [clearedResponse] = await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname ===
          `/api/records/IconProbe/${browserEvent.id}` &&
        response.request().method() === 'PATCH',
    ),
    (async () => {
      await clearRelation.click();
      await relationCard
        .getByRole('textbox', { name: 'name', exact: true })
        .first()
        .click();
    })(),
  ]);
  assert.equal(clearedResponse.status(), 200, await clearedResponse.text());
  assert.equal(
    clearedResponse.request().postDataJSON().values.timedProbe,
    null,
  );
  assert.equal(
    await page.getByText('CancelledError', { exact: true }).count(),
    0,
  );
  await page.reload();
  const details = relationCard.getByRole('button', {
    name: 'Подробности',
    exact: true,
  });
  await details.waitFor();
  if ((await details.getAttribute('aria-expanded')) === 'false')
    await details.click();
  await expect(details).toHaveAttribute('aria-expanded', 'true');
  await singleRelation.waitFor();
  await expect(relationInput).toHaveValue('');
  const reloaded = await fetch(
    `${origin}/api/relations/IconProbe/timedProbe/query`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        anchor: { objectKey: 'IconProbe', recordId: browserEvent.id },
      }),
    },
  );
  assert.equal(reloaded.status, 200);
  assert.deepEqual((await reloaded.json()).items, []);
  assert.equal(
    await page.getByText('CancelledError', { exact: true }).count(),
    0,
  );
  await sourcePage.close();
  await memberPage.close();
  browserStep = 'load all workflow canvas icons';
  await page.goto(`${origin}/automations/new`);
  await expect(page.locator('.vue-flow__controls svg.tabler-icon')).toHaveCount(
    4,
  );
  await visibleGlyphs('.vue-flow__controls svg.tabler-icon');
  assert.deepEqual(external, [], 'Icons require no external requests');
  await page.reload();
  await page.locator('#main-content').waitFor();
  assert.deepEqual(errors, [], 'Browser runtime errors');
  browserStep = 'opt-in live browser contracts';
  const liveConfig = resolve(directory, 'live-browser.config.mjs');
  const reportFile = resolve(directory, 'live-results.json');
  writeFileSync(
    liveConfig,
    `import { defineConfig } from ${JSON.stringify(pathToFileURL(resolve('app/node_modules/@playwright/test/index.mjs')).href)};
export default defineConfig(${JSON.stringify({
      testDir: resolve('app/client/tests/e2e'),
      workers: 1,
      retries: 0,
      reporter: [['list'], ['json', { outputFile: reportFile }]],
      outputDir: resolve(directory, 'live-browser-results'),
      use: {
        baseURL: origin,
        channel: process.env.MP_CRM_BROWSER_CHANNEL,
        trace: 'off',
        video: 'off',
        screenshot: 'off',
      },
    })});\n`,
  );
  const liveResult = spawnSync(
    process.execPath,
    [
      resolve('app/node_modules/@playwright/test/cli.js'),
      'test',
      '--config',
      liveConfig,
      '--forbid-only',
      ...liveFilters,
    ],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        MP_CRM_DISPOSABLE_BROWSER: '1',
        MP_CRM_BROWSER_EMAIL: 'admin@ci.example.org',
        MP_CRM_BROWSER_PASSWORD: password,
      },
    },
  );
  assert.equal(liveResult.status, 0, 'Authenticated live browser contracts');
  verifyBrowserReport(reportFile, liveSpecs);
  const logs = dockerOutput(['logs', '--no-color'], { includeStderr: true });
  assert.ok(
    !logs.includes(databasePassword),
    'Database password leaked in logs',
  );
  assert.ok(
    !logs.includes(encodeURIComponent(databasePassword)),
    'Encoded database password leaked in logs',
  );
  assert.ok(!logs.includes(password), 'Administrator password leaked in logs');
  assert.ok(
    !logs.includes(encodeURIComponent(password)),
    'Encoded administrator password leaked in logs',
  );
  console.info(
    `${mode}: bootstrap, login, mutation, OpenAPI, restart, configuration, worker and browser passed`,
  );
} catch (error) {
  console.error('Lifecycle browser step:', browserStep);
  console.error('Browser runtime errors:', browserErrors);
  console.error('Browser authentication responses:', authenticationResponses);
  console.error('Recent configuration responses:', configurationResponses);
  console.error('Pending browser requests:', [...pendingBrowserRequests]);
  console.error('Browser network errors:', browserNetworkErrors);
  try {
    let webLogs = dockerOutput(['logs', '--no-color', '--tail', '30', 'web'], {
      includeStderr: true,
    });
    for (const [key, secret] of Object.entries(settings)) {
      if (key.includes('PASSWORD') && secret)
        webLogs = webLogs
          .replaceAll(secret, '[redacted]')
          .replaceAll(encodeURIComponent(secret), '[redacted]');
    }
    console.error('Web service diagnostics:', webLogs);
  } catch (diagnosticError) {
    console.error(
      'Web service diagnostics unavailable:',
      diagnosticError.message,
    );
  }
  if (diagnosticPage && !diagnosticPage.isClosed()) {
    console.error('Browser location:', diagnosticPage.url());
    try {
      console.error(
        'View toolbar geometry:',
        JSON.stringify(
          await diagnosticPage
            .locator('.records-split__list .records-workspace-toolbar')
            .evaluateAll((toolbars) =>
              toolbars.map((toolbar) => ({
                viewport: window.innerWidth,
                clientWidth: toolbar.clientWidth,
                scrollWidth: toolbar.scrollWidth,
                bounds: toolbar.getBoundingClientRect().toJSON(),
                buttons: [
                  ...toolbar.querySelectorAll('.record-view-switcher button'),
                ].map((button) => ({
                  label: button.getAttribute('aria-label'),
                  bounds: button.getBoundingClientRect().toJSON(),
                })),
              })),
            ),
          null,
          2,
        ),
      );
      await diagnosticPage.screenshot({
        path: resolve('.runtime', `ops-${mode}-lifecycle-failure.png`),
        fullPage: true,
      });
      console.error(
        'Browser accessibility snapshot:',
        (await diagnosticPage.locator('body').ariaSnapshot({ timeout: 5000 }))
          .replaceAll(password, '[redacted]')
          .slice(0, 16000),
      );
    } catch (snapshotError) {
      console.error(
        'Accessibility snapshot unavailable:',
        snapshotError.message,
      );
    }
  }
  throw error;
} finally {
  await browser?.close();
  try {
    if (existsSync(deployPath)) docker(clearFixtureDeploymentState);
  } finally {
    docker(['down', '--volumes', '--remove-orphans']);
    rmSync(directory, { recursive: true, force: true });
  }
}
