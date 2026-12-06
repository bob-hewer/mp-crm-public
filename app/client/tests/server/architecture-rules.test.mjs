import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boundaryViolation } from '../../scripts/architecture-rules.mjs';
import { checkArchitecture } from '../../scripts/check-architecture.mjs';

test('platform and optional module boundaries remain explicit', () => {
  assert.ok(boundaryViolation('client/src/core/x.ts', 'client/src/platform/identity/routes.ts'));
  assert.ok(
    boundaryViolation(
      'client/src/platform/identity/a.ts',
      'client/src/platform/operations/application/operations-api.ts',
    ),
  );
  assert.ok(
    boundaryViolation('client/src/platform/identity/a.ts', 'modules/Music/client/public.ts'),
  );
  assert.ok(
    boundaryViolation('modules/Music/client/a.ts', 'client/src/platform/identity/routes.ts'),
  );
  assert.ok(boundaryViolation('client/src/bootstrap/a.ts', 'server/src/a.py'));
  assert.equal(
    boundaryViolation('client/src/bootstrap/a.ts', 'client/src/platform/identity/routes.ts'),
    null,
  );
  assert.equal(
    boundaryViolation(
      'client/src/platform/identity/views/a.vue',
      'client/src/platform/identity/application/a.ts',
    ),
    null,
  );
});

function createFixture(t, files) {
  const directory = mkdtempSync(join(tmpdir(), 'mp-crm-architecture-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const workspace = join(directory, 'app');
  const tablerPlugin = new URL('../../build/tabler-icons.ts', import.meta.url).href;
  const fixture = {
    'package.json': '{"type":"module"}',
    'client/tsconfig.json': JSON.stringify({
      compilerOptions: {
        module: 'ESNext',
        moduleResolution: 'Bundler',
        paths: { '#types/*': ['./src/*'] },
      },
    }),
    'client/vite.config.ts': `
      import { fileURLToPath } from 'node:url';
      import { tablerIcons } from ${JSON.stringify(tablerPlugin)};
      export default {
        root: fileURLToPath(new URL('.', import.meta.url)),
        resolve: { alias: { '@fixture': fileURLToPath(new URL('./src', import.meta.url)) } },
        plugins: [tablerIcons()],
      };
    `,
    ...files,
  };
  for (const [file, contents] of Object.entries(fixture)) {
    const target = join(workspace, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  return workspace;
}

async function checkFixture(t, files) {
  return (await checkArchitecture(createFixture(t, files))).errors;
}

test('reads both SFC scripts and applies runtime and type-only boundaries', async (t) => {
  const errors = await checkFixture(t, {
    'client/src/core/Forbidden.vue': `
      <script lang="ts">
      export { allowed } from '@fixture/platform/one/feature';
      </script>
      <script setup lang="ts">
      import type { Model } from '#types/platform/two/private';
      </script>
      <template><div /></template>
    `,
    'client/src/platform/one/feature/index.ts': 'export const allowed = 1;',
    'client/src/platform/two/private.ts': 'export type Model = string;',
  });
  assert.deepEqual(errors.toSorted(), [
    'client/src/core/Forbidden.vue: Generic core cannot import platform or domain implementations: client/src/platform/one/feature/index.ts',
    'client/src/core/Forbidden.vue: Generic core cannot import platform or domain implementations: client/src/platform/two/private.ts',
  ]);
});

test('rejects a runtime cycle through SFC, export-from and static dynamic imports', async (t) => {
  const errors = await checkFixture(t, {
    'client/src/core/A.vue': `<script setup lang="ts">import './b';</script>`,
    'client/src/core/b.ts': `export { load } from './c';`,
    'client/src/core/c.ts': `export const load = () => import('./A.vue');`,
    'client/src/core/self.ts': 'export const load = () => import(`./self`);',
  });
  assert.equal(errors.length, 2);
  assert.match(
    errors.find((error) => error.includes('A.vue')),
    /Runtime import cycle: .*A\.vue.*b\.ts.*c\.ts/u,
  );
  assert.match(
    errors.find((error) => error.includes('self.ts')),
    /Runtime import cycle: .*self\.ts/u,
  );
});

test('keeps type-only and permitted runtime edges out of cycle failures', async (t) => {
  const errors = await checkFixture(t, {
    'client/src/core/A.vue': `<script setup lang="ts">import './b'; import type { Model } from './b';</script>`,
    'client/src/core/b.ts': `export type { default as View } from './A.vue'; export type Model = string;`,
    'client/src/core/c.ts': `export const load = () => import('@fixture/core/A.vue');`,
    'client/src/platform/one/use.ts': `export { local } from './local';`,
    'client/src/platform/one/local.ts': `export const local = 1;`,
    'modules/other/client/use.ts': `export { data } from '../../example/client/public';`,
    'modules/example/client/public.ts': `export const data = 1;`,
  });
  assert.deepEqual(errors, []);
});

test('a type-only edge beside a runtime edge to the same module does not hide a cycle', async (t) => {
  const errors = await checkFixture(t, {
    'client/src/core/a.ts': `import type { Model } from './b'; export { load } from './b';`,
    'client/src/core/b.ts': `export type Model = string; export const load = () => import('./a');`,
  });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Runtime import cycle: .*a\.ts.*b\.ts/u);
});

test('rejects missing and escaping paths, private module imports and server implementations', async (t) => {
  const errors = await checkFixture(t, {
    '../outside.ts': 'export {};',
    'client/src/bootstrap/use.ts': `
      import '@fixture/missing';
      export const load = () => import('./missing');
      import '../../../../outside';
      import '../../../server/implementation';
    `,
    'server/implementation.ts': 'export {};',
    'modules/example/client/private.ts': 'export type Model = string;',
    'modules/other/client/use.ts': `export type { Model } from '../../example/client/private';`,
  });
  assert.deepEqual(errors.toSorted(), [
    'client/src/bootstrap/use.ts: Client cannot import a server implementation: server/implementation.ts',
    'client/src/bootstrap/use.ts: unresolved/outside import ../../../../outside',
    'client/src/bootstrap/use.ts: unresolved/outside import ./missing',
    'client/src/bootstrap/use.ts: unresolved/outside import @fixture/missing',
    'modules/other/client/use.ts: Cross-module imports must use the public contract: modules/example/client/private.ts',
  ]);
});

test('validates virtual modules through the actual Tabler Vite plugin', async (t) => {
  const errors = await checkFixture(t, {
    'client/src/core/icons.ts': `
      import { icons } from 'virtual:mp-crm-icons/eager';
      export const load = () => import('virtual:mp-crm-icons/catalogue');
      export const typo = () => import('virtual:mp-crm-icons/catalogue-typo');
      export const fake = () => import('virtual:other/missing');
    `,
  });
  assert.deepEqual(errors.toSorted(), [
    'client/src/core/icons.ts: unresolved/outside import virtual:mp-crm-icons/catalogue-typo',
    'client/src/core/icons.ts: unresolved/outside import virtual:other/missing',
  ]);
});

test('continues to enforce independent source and dependency policies', async (t) => {
  const errors = await checkFixture(t, {
    'client/src/core/Raw.vue': `<template><div v-html="content" /></template>`,
    'client/src/core/Invalid.vue': '<script setup lang="ts">',
    'client/src/core/.hidden/unsafe.ts': `
      // @ts-ignore
      const evalCode: any = eval('1');
      new Function('return 2');
      const valid = 'i-tabler-bold';
      const unknown = 'i-tabler-unrecognized-test-glyph';
      const forbidden = 'i-heroicons-home';
      import 'pinia';
      export { api } from '@nestjs/core';
      const load = () => import('react');
      import type { Model } from '@core/contracts';
    `,
  });
  assert.match(errors.join('\n'), /Raw\.vue: type\/lint bypass or raw HTML is forbidden/u);
  assert.match(errors.join('\n'), /Invalid\.vue: invalid SFC/u);
  for (const message of [
    'type/lint bypass or raw HTML is forbidden',
    'explicit any is forbidden',
    'dynamic code execution is forbidden',
    'unknown Tabler icon unrecognized-test-glyph',
    "non-Tabler icon 'i-heroicons-home",
    'Pinia is reserved for ephemeral shell state',
    'legacy runtime dependency @nestjs/core',
    'legacy runtime dependency react',
    'legacy runtime dependency @core/contracts',
  ]) {
    assert.ok(errors.includes(`client/src/core/.hidden/unsafe.ts: ${message}`), message);
  }
  assert.equal(
    errors.filter((error) => error.endsWith('dynamic code execution is forbidden')).length,
    2,
  );
  assert.ok(!errors.some((error) => error.includes('unknown Tabler icon bold')));
});

test('disables the configured Vite watcher for architecture resolution', async (t) => {
  const workspace = createFixture(t, {
    'client/src/core/valid.ts': 'export const valid = 1;',
    'client/vite.config.ts': `
      import { writeFileSync } from 'node:fs';
      import { fileURLToPath } from 'node:url';
      let watchChecks = 0;
      export default {
        root: fileURLToPath(new URL('.', import.meta.url)),
        server: {
          watch: { usePolling: true, ignored() { watchChecks++; return false; } },
        },
        plugins: [{
          name: 'observe-architecture-watcher',
          configureServer(server) {
            server.watcher.add(fileURLToPath(new URL('./src/core/valid.ts', import.meta.url)));
            writeFileSync(new URL('./watch-inspection.json', import.meta.url), JSON.stringify({
              disabled: server.config.server.watch === null,
              watchChecks,
              watched: server.watcher.getWatched(),
            }));
          },
        }],
      };
    `,
  });
  assert.deepEqual((await checkArchitecture(workspace)).errors, []);
  const observation = JSON.parse(
    readFileSync(join(workspace, 'client/watch-inspection.json'), 'utf8'),
  );
  assert.deepEqual(observation, { disabled: true, watchChecks: 0, watched: {} });
});

test('uses one graph node and the actual import context for an in-workspace source symlink', async (t) => {
  const workspace = createFixture(t, {
    'client/src/core/a.ts': `import './link';`,
    'bridge.ts': `import '@fixture/core/a'; import './resource';`,
    'resource.ts': 'export const value = 1;',
  });
  symlinkSync('../../../bridge.ts', join(workspace, 'client/src/core/link.ts'));

  const { errors } = await checkArchitecture(workspace);
  assert.deepEqual(errors, ['Runtime import cycle: client/src/core/a.ts, client/src/core/link.ts']);
});

test('applies boundary rules to symlink entry paths and their real files', async (t) => {
  const workspace = createFixture(t, {
    'client/src/core/use.ts': `
      import '@fixture/platform/one/shortcut';
      import './server-link';
      import type { Model } from '../../../modules/example/client/public';
      import '../shared';
    `,
    'client/src/platform/one/private.ts': 'export const value = 1;',
    'client/src/shared.ts': 'export const value = 1; export type Model = string;',
    'bridge.ts': `import '@fixture/platform/one/private';`,
    'server/implementation.ts': 'export const value = 1;',
  });
  symlinkSync('../../shared.ts', join(workspace, 'client/src/platform/one/shortcut.ts'));
  mkdirSync(join(workspace, 'modules/example/client'), { recursive: true });
  symlinkSync('../../../client/src/shared.ts', join(workspace, 'modules/example/client/public.ts'));
  symlinkSync(
    '../../../server/implementation.ts',
    join(workspace, 'client/src/core/server-link.ts'),
  );
  symlinkSync('../../../bridge.ts', join(workspace, 'client/src/core/bridge-link.ts'));

  const { errors } = await checkArchitecture(workspace);
  assert.deepEqual(errors.toSorted(), [
    'client/src/core/bridge-link.ts: Generic core cannot import platform or domain implementations: client/src/platform/one/private.ts',
    'client/src/core/use.ts: Client cannot import a server implementation: server/implementation.ts',
    'client/src/core/use.ts: Generic core cannot import platform or domain implementations: client/src/platform/one/shortcut.ts',
    'client/src/core/use.ts: Generic core cannot import platform or domain implementations: modules/example/client/public.ts',
  ]);
});

test('rejects source symlinks and imports that leave the workspace', async (t) => {
  const workspace = createFixture(t, {
    'client/src/core/use.ts': `import './external-link';`,
    '../outside.ts': 'export const value = 1;',
  });
  symlinkSync('../../../../outside.ts', join(workspace, 'client/src/core/external-link.ts'));

  const { errors } = await checkArchitecture(workspace);
  assert.deepEqual(errors.toSorted(), [
    'client/src/core/external-link.ts: source file resolves outside the app workspace',
    'client/src/core/use.ts: unresolved/outside import ./external-link',
  ]);
});
