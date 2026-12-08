import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyUpgradeStorage } from './upgrade-storage.mjs';

const clean = [
  { kind: 'table', name: 'auth_api_credential', definition: 'r' },
  {
    kind: 'constraint',
    name: 'auth_api_credential.owner',
    definition: 'FOREIGN KEY',
  },
];
function fixture({
  upgraded = clean,
  baselineStorage = clean,
  revisions = { deployment: '1.5.0' },
  installFails = false,
  cleanIdentifiers = { names: {}, contextChecks: {} },
  upgradedIdentifiers = cleanIdentifiers,
} = {}) {
  const calls = [];
  const compose = (...args) => {
    calls.push(args);
    if (args.includes('python')) {
      return JSON.stringify(
        args.includes('MP_CRM_DATABASE_NAME=mp_crm_clean_comparison')
          ? cleanIdentifiers
          : upgradedIdentifiers,
      );
    }
    if (args[0] === 'run' && installFails) throw new Error('Installer failed');
    if (args.includes('-Atc')) {
      const baseline = args.includes('mp_crm_clean_comparison');
      return JSON.stringify(
        args.at(-1).includes('jsonb_build_object')
          ? baseline
            ? { deployment: '1.5.0' }
            : revisions
          : baseline
            ? baselineStorage
            : upgraded,
      );
    }
    return '';
  };
  return { calls, compose };
}

test('clean candidate contracts are required while extra user storage is preserved', () => {
  const f = fixture({
    upgraded: [
      ...clean,
      { kind: 'table', name: 'custom_object', definition: 'r' },
    ],
  });
  assert.equal(
    verifyUpgradeStorage(f.compose, {
      user: 'crm_owner',
      administrator: 'cluster_admin',
    }).status,
    'passed',
  );
  assert.deepEqual(f.calls[0], [
    'exec',
    '-T',
    'db',
    'createdb',
    '-U',
    'cluster_admin',
    '--owner',
    'crm_owner',
    '--template',
    'template0',
    'mp_crm_clean_comparison',
  ]);
  const initialize = f.calls.find((args) =>
    args.at(-1)?.includes('mp-crm-install'),
  );
  assert.ok(
    initialize?.includes('MP_CRM_DATABASE_NAME=mp_crm_clean_comparison'),
  );
  assert.match(initialize.at(-1), /mp-crm-install --transition$/);
  assert.ok(
    !initialize.some((arg) => arg.includes('BOOTSTRAP_ADMIN')),
    'The comparison installation needs no bootstrap credentials',
  );
  assert.ok(f.calls.at(-1).includes('dropdb'));
});

for (const upgraded of [
  clean.slice(1),
  [clean[0], { ...clean[1], definition: 'wrong constraint' }],
]) {
  test(`missing or different upgrade DDL fails closed: ${upgraded[0].kind}`, () => {
    const f = fixture({ upgraded });
    assert.throws(() => verifyUpgradeStorage(f.compose), /differs from clean/);
    assert.ok(f.calls.at(-1).includes('dropdb'));
  });
}

test('owner revision mismatch fails even when all physical definitions match', () => {
  const f = fixture({ revisions: { deployment: '1.4.3' } });
  assert.throws(() => verifyUpgradeStorage(f.compose), /same owner revisions/);
  assert.ok(f.calls.at(-1).includes('dropdb'));
});

test('failed clean comparison install still removes its disposable database', () => {
  const f = fixture({ installFails: true });
  assert.throws(() => verifyUpgradeStorage(f.compose), /Installer failed/);
  assert.ok(f.calls.at(-1).includes('dropdb'));
});

test('same-name constraints and overloaded functions retain every definition', () => {
  const definitions = [
    ...clean,
    { ...clean[1], definition: 'NOT NULL owner' },
    { kind: 'function', name: 'lookup', definition: 'lookup(integer)' },
    { kind: 'function', name: 'lookup', definition: 'lookup(text)' },
  ];
  const f = fixture({ upgraded: definitions, baselineStorage: definitions });
  assert.equal(verifyUpgradeStorage(f.compose).status, 'passed');
  const missing = fixture({
    upgraded: definitions.slice(0, -1),
    baselineStorage: definitions,
  });
  assert.throws(
    () => verifyUpgradeStorage(missing.compose),
    /differs from clean/,
  );
});

test('duplicate physical entries must occur as often as in the clean catalogue', () => {
  const f = fixture({ baselineStorage: [...clean, clean[1]] });
  assert.throws(() => verifyUpgradeStorage(f.compose), /differs from clean/);
});

test('unchanged published blob cleanup body may retain its original whitespace', () => {
  const definition =
    'CREATE OR REPLACE FUNCTION public.mp_queue_blob_deletion() RETURNS trigger ' +
    'LANGUAGE plpgsql AS $function$ BEGIN ' +
    'INSERT INTO mp_blob_deletion (backend, blob_key) ' +
    'VALUES (OLD.backend, OLD.blob_key) ON CONFLICT DO NOTHING; ' +
    'RETURN OLD; END $function$';
  const baselineStorage = [
    { kind: 'function', name: 'mp_queue_blob_deletion', definition },
  ];
  const f = fixture({
    baselineStorage,
    upgraded: [
      { ...baselineStorage[0], definition: definition.replaceAll(' ', '\n  ') },
    ],
  });
  assert.equal(verifyUpgradeStorage(f.compose).status, 'passed');
  const changed = fixture({
    baselineStorage,
    upgraded: [
      {
        ...baselineStorage[0],
        definition: definition.replace('OLD.blob_key', 'NEW.blob_key'),
      },
    ],
  });
  assert.throws(
    () => verifyUpgradeStorage(changed.compose),
    /differs from clean/,
  );
});

test('whitespace inside arbitrary SQL function literals remains significant', () => {
  const baselineStorage = [
    { kind: 'function', name: 'custom', definition: "SELECT 'two  spaces'" },
  ];
  const f = fixture({
    baselineStorage,
    upgraded: [{ ...baselineStorage[0], definition: "SELECT 'two spaces'" }],
  });
  assert.throws(() => verifyUpgradeStorage(f.compose), /differs from clean/);
});

test('registry-derived names preserve relation ownership, constraint type and SQL', () => {
  const make = (table) => [
    { kind: 'table', name: table, definition: 'r' },
    {
      kind: 'constraint',
      name: table + '.' + table + '_source_id_fkey',
      definition: 'FOREIGN KEY (source_id) REFERENCES "record_Task"(record_id)',
    },
  ];
  const contract = (table, key) => ({
    names: { [table]: key },
    contextChecks: {},
  });
  const baseline = 'rel_task_lists_1234567890';
  const upgraded = 'rel_task_lists_abcdef0123';
  const data = {
    baselineStorage: make(baseline),
    upgraded: make(upgraded),
    cleanIdentifiers: contract(baseline, 'relation:Task.lists'),
    upgradedIdentifiers: contract(upgraded, 'relation:Task.lists'),
  };
  assert.equal(verifyUpgradeStorage(fixture(data).compose).status, 'passed');
  for (const invalid of [
    { upgradedIdentifiers: contract(upgraded, 'relation:Task.tags') },
    {
      upgraded: [
        make(upgraded)[0],
        { ...make(upgraded)[1], definition: 'PRIMARY KEY (source_id)' },
      ],
    },
  ]) {
    assert.throws(
      () => verifyUpgradeStorage(fixture({ ...data, ...invalid }).compose),
      /differs from clean/,
    );
  }
});

test('PostgreSQL truncates generated relation NOT NULL names independently of the registry', () => {
  const clean = 'rel_planning_resource_booking_users_1d9d6777d3';
  const upgraded = 'rel_planning_resource_booking_users_9294afcb80';
  const constraint = (table, definition = 'NOT NULL source_id') => ({
    kind: 'constraint',
    name: table + '.' + table.slice(0, 44) + '_source_id_not_null',
    definition,
  });
  const identifiers = (table) => ({
    names: { [table]: 'relation:PlanningResource.bookingUsers' },
    contextChecks: {},
  });
  const data = {
    baselineStorage: [constraint(clean)],
    upgraded: [constraint(upgraded)],
    cleanIdentifiers: identifiers(clean),
    upgradedIdentifiers: identifiers(upgraded),
  };
  assert.equal(verifyUpgradeStorage(fixture(data).compose).status, 'passed');
  assert.throws(
    () =>
      verifyUpgradeStorage(
        fixture({
          ...data,
          upgraded: [constraint(upgraded, 'NOT NULL target_id')],
        }).compose,
      ),
    /differs from clean/,
  );
});

test('custom Task context target sets must exactly match each installation registry', () => {
  const entry = (definition) => ({
    kind: 'constraint',
    name: 'contexts.allowlist',
    definition,
  });
  const cleanCheck = 'CHECK (false)';
  const customCheck = "CHECK (target_object_id = 'custom-id'::uuid)";
  const identifiers = (expected) => ({
    names: {},
    contextChecks: { 'contexts.allowlist': expected },
  });
  const data = {
    baselineStorage: [entry(cleanCheck)],
    upgraded: [entry(customCheck)],
    cleanIdentifiers: identifiers(cleanCheck),
    upgradedIdentifiers: identifiers(customCheck),
  };
  assert.equal(verifyUpgradeStorage(fixture(data).compose).status, 'passed');
  for (const broken of [cleanCheck, 'CHECK (true)']) {
    assert.throws(
      () =>
        verifyUpgradeStorage(
          fixture({ ...data, upgraded: [entry(broken)] }).compose,
        ),
      /Invalid Task context allowlist/,
    );
  }
});
