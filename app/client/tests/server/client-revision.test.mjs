import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { build, createServer } from 'vite';
import { clientRevision } from '../../build/client-revision.ts';

const index = '<!doctype html><html><head></head><body></body></html>';
const stamp = /name="mp-crm-revision" content="([^"]+)"/;

async function createClientDevServer(t, hmr) {
  const root = await mkdtemp(resolve(tmpdir(), 'mp-crm-client-revision-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const server = await createServer({
    root,
    configFile: false,
    plugins: [clientRevision()],
    server: { hmr, middlewareMode: true, ws: false },
  });
  t.after(() => server.close());
  return server;
}

test('lets Vite handle updates when HMR is enabled', async (t) => {
  const server = await createClientDevServer(t, true);

  const html = await server.transformIndexHtml('/', index);

  assert.match(html, /src="\/@vite\/client"/);
  assert.doesNotMatch(html, /name="mp-crm-revision"/);
});

test('stamps source changes for manual reload when HMR is disabled', async (t) => {
  const server = await createClientDevServer(t, false);
  const before = (await server.transformIndexHtml('/', index)).match(stamp)?.[1];

  server.watcher.emit('all', 'change', resolve(server.config.root, 'client/src/theme.css'));
  const after = (await server.transformIndexHtml('/', index)).match(stamp)?.[1];

  assert.ok(before);
  assert.ok(after);
  assert.notEqual(after, before);
});

test('builds stamp the HTML and revision endpoint with the same revision', async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), 'mp-crm-client-revision-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  await writeFile(resolve(root, 'index.html'), index);
  const bundle = await build({
    root,
    configFile: false,
    plugins: [clientRevision()],
    server: { hmr: true },
    build: { write: false },
    logLevel: 'silent',
  });

  const html = bundle.output.find((file) => file.fileName === 'index.html');
  const endpoint = bundle.output.find((file) => file.fileName === 'client-revision.json');
  const revision = String(html?.source).match(stamp)?.[1];
  assert.ok(revision);
  assert.deepEqual(JSON.parse(String(endpoint?.source)), { revision });
});
