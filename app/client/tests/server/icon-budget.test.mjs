import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const checkBudget = fileURLToPath(new URL('../../scripts/check-icon-budget.mjs', import.meta.url));

test('the icon budget counts transitive catalogue chunks outside the startup graph', (t) => {
  const dist = mkdtempSync(join(tmpdir(), 'mp-crm-icon-budget-'));
  t.after(() => rmSync(dist, { recursive: true, force: true }));
  mkdirSync(join(dist, '.vite'));

  const catalogue = 'virtual:mp-crm-icons/catalogue';
  const partition = 'virtual:mp-crm-icons/partition/a';
  const manifest = {
    'entry.html': { file: 'entry.js', isEntry: true, imports: ['shared'] },
    [catalogue]: {
      file: 'catalogue.js',
      isDynamicEntry: true,
      imports: ['router'],
      dynamicImports: [partition],
    },
    [partition]: { file: 'glyph.js', isDynamicEntry: true },
    router: { file: 'router.js', imports: ['shared', 'cold'] },
    shared: { file: 'shared.js' },
    cold: { file: 'cold.js' },
  };
  writeFileSync(join(dist, '.vite/manifest.json'), JSON.stringify(manifest));

  // Fixed data with a compressed size over 64 kB, for either graph position.
  const largeChunk = createHash('shake256', { outputLength: 77_203 })
    .update('MP CRM icon-budget test')
    .digest();
  for (const file of ['entry.js', 'catalogue.js', 'glyph.js', 'router.js'])
    writeFileSync(join(dist, file), 'export {};');
  writeFileSync(join(dist, 'shared.js'), largeChunk);
  writeFileSync(join(dist, 'cold.js'), 'export {};');

  const warm = spawnSync(process.execPath, [checkBudget, dist], { encoding: 'utf8' });
  assert.equal(warm.status, 0, warm.stderr);
  assert.equal(JSON.parse(warm.stdout).coldCatalogue.gzip, 3 * gzipSync('export {};').length);

  writeFileSync(join(dist, 'cold.js'), largeChunk);
  const cold = spawnSync(process.execPath, [checkBudget, dist], { encoding: 'utf8' });
  assert.equal(cold.status, 1, cold.stdout || cold.stderr);
  assert.match(cold.stderr, /exceed 64 kB gzip/);
});
