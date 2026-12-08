import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Use the same complete PostgreSQL catalogue probe as the owner migration tests.
const storageSql = readFileSync(
  new URL('../../app/server/tests/service-storage.sql', import.meta.url),
  'utf8',
);
const revisionsSql = `SELECT jsonb_build_object(
  'identity', (SELECT revision FROM mp_identity_schema),
  'auth', (SELECT revision FROM mp_auth_schema),
  'access', (SELECT schema_revision FROM mp_access_schema),
  'configuration', (SELECT revision FROM mp_configuration_schema),
  'execution', (SELECT revision FROM mp_execution_schema),
  'presentation', (SELECT revision FROM mp_presentation_schema),
  'deployment', (SELECT version FROM mp_deployment_state),
  'factory', (SELECT factory_digest FROM mp_deployment_state)
)::text`;

const blobCleanupDefinition =
  'CREATE OR REPLACE FUNCTION public.mp_queue_blob_deletion() RETURNS trigger ' +
  'LANGUAGE plpgsql AS $function$ BEGIN ' +
  'INSERT INTO mp_blob_deletion (backend, blob_key) ' +
  'VALUES (OLD.backend, OLD.blob_key) ON CONFLICT DO NOTHING; ' +
  'RETURN OLD; END $function$';

const identifierProbe = readFileSync(
  new URL('./storage-identifiers.py', import.meta.url),
  'utf8',
);

function storageIdentity(entry, identifiers) {
  let name = entry.name;
  let definition = entry.definition;
  if (entry.kind === 'constraint') {
    const [table, constraint] = name.split('.');
    const column = definition.match(/^NOT NULL (source_id|target_id)$/)?.[1];
    if (column && identifiers.names[table]?.startsWith('relation:')) {
      const suffix = `_${column}_not_null`;
      // PostgreSQL limits these generated identifiers to 63 bytes and
      // shortens the ASCII table prefix before appending the column and label.
      if (constraint === table.slice(0, 63 - suffix.length) + suffix)
        name = `${table}.${table}${suffix}`;
    }
  }
  if (
    entry.kind === 'constraint' &&
    Object.hasOwn(identifiers.contextChecks, entry.name)
  ) {
    assert.equal(
      definition,
      identifiers.contextChecks[entry.name],
      'Invalid Task context allowlist',
    );
    definition = 'validated Task context allowlist';
  }
  // The existing collaboration owner accepts the unchanged 1.4 trigger body
  // without rewriting it. Recognize only that exact body, not arbitrary SQL
  // whitespace (which can change literals in other functions).
  if (
    entry.kind === 'function' &&
    entry.name === 'mp_queue_blob_deletion' &&
    definition.replaceAll(/\s+/g, ' ').trim() === blobCleanupDefinition
  ) {
    definition = blobCleanupDefinition;
  }
  // Generated PostgreSQL names for unnamed PK/FK/NOT NULL constraints start
  // with their owning table name. Preserve the complete generated suffix.
  function normalize(value) {
    return value.replace(/'(?:''|[^'])*'|[A-Za-z_][A-Za-z_0-9]*/g, (token) => {
      if (Object.hasOwn(identifiers.names, token))
        return identifiers.names[token];
      const table = token.match(/^(rel_\w+?_[a-f0-9]{10})_/);
      return table && Object.hasOwn(identifiers.names, table[1])
        ? identifiers.names[table[1]] + token.slice(table[1].length)
        : token;
    });
  }
  return JSON.stringify([entry.kind, normalize(name), normalize(definition)]);
}

export function verifyUpgradeStorage(
  compose,
  {
    database = 'mp_crm_test',
    user = 'mp_crm_test',
    administrator = 'postgres',
  } = {},
) {
  const cleanDatabase = 'mp_crm_clean_comparison';
  const query = (database, sql) =>
    JSON.parse(
      compose(
        'exec',
        '-T',
        'db',
        'psql',
        '-v',
        'ON_ERROR_STOP=1',
        '-U',
        user,
        '-d',
        database,
        '-Atc',
        sql,
      ).trim(),
    );
  compose(
    'exec',
    '-T',
    'db',
    'createdb',
    '-U',
    administrator,
    '--owner',
    user,
    '--template',
    'template0',
    cleanDatabase,
  );
  try {
    compose(
      'run',
      '--rm',
      '--no-deps',
      '-T',
      '-e',
      `MP_CRM_DATABASE_NAME=${cleanDatabase}`,
      'install',
      'sh',
      '-ec',
      // Keep factory publication isolated from the upgraded configuration volume.
      'configuration_root=$(mktemp -d)\n' +
        'MP_CRM_CONFIGURATION_SOURCE_ROOT="$configuration_root" exec mp-crm-install --transition',
    );
    const clean = query(cleanDatabase, storageSql);
    const identifiers = (database) =>
      JSON.parse(
        compose(
          'run',
          '--rm',
          '--no-deps',
          '-T',
          '-e',
          `MP_CRM_DATABASE_NAME=${database}`,
          'install',
          'python',
          '-c',
          identifierProbe,
        ),
      );
    const upgradedIdentifiers = identifiers(database);
    const cleanIdentifiers = identifiers(cleanDatabase);
    // PostgreSQL may reuse a constraint name for different constraint kinds;
    // overloaded functions also share names. Preserve every catalogue entry.
    const upgraded = new Map();
    for (const entry of query(database, storageSql)) {
      const key = storageIdentity(entry, upgradedIdentifiers);
      upgraded.set(key, (upgraded.get(key) ?? 0) + 1);
    }
    for (const entry of clean) {
      const key = storageIdentity(entry, cleanIdentifiers);
      const count = upgraded.get(key) ?? 0;
      assert.ok(
        count > 0,
        `Published-image upgrade differs from clean candidate storage: ${entry.kind}:${entry.name}: ${entry.definition}`,
      );
      upgraded.set(key, count - 1);
    }
    assert.deepEqual(
      query(database, revisionsSql),
      query(cleanDatabase, revisionsSql),
      'Published-image upgrade must install the same owner revisions and factory contract',
    );
    return {
      definitions: clean.length,
      revisions: 'matched',
      status: 'passed',
    };
  } finally {
    compose('exec', '-T', 'db', 'dropdb', '-U', administrator, cleanDatabase);
  }
}
