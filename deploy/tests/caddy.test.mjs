import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { connect } from 'node:http2';
import { get as httpsGet } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const caddyfile = fileURLToPath(new URL('../Caddyfile', import.meta.url));
const caddy = process.env.CADDY_BINARY ?? 'caddy';
const archive = Buffer.alloc(8 * 1024 * 1024, 0x61);
const archiveChecksum = createHash('sha256').update(archive).digest('hex');
const spa = '<!doctype html><div id="app"></div>';
const attachment = '/api/collaboration/Task/attachments/42/download';

async function listen(t, server) {
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `127.0.0.1:${server.address().port}`;
}

async function unusedAddress() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = `127.0.0.1:${server.address().port}`;
  await new Promise((resolve) => server.close(resolve));
  return address;
}

async function startCaddy(
  t,
  {
    api,
    vite,
    root,
    site,
    redirectSite,
    origin,
    config = caddyfile,
    extendedConnect = false,
  },
) {
  await access(config);
  const address = site ?? `http://${await unusedAddress()}`;
  const healthAddress = await unusedAddress();
  const storage = await mkdtemp(join(tmpdir(), 'mp-crm-caddy-storage-'));
  const child = spawn(
    caddy,
    ['run', '--config', config, '--adapter', 'caddyfile'],
    {
      env: {
        ...process.env,
        ...(extendedConnect ? { GODEBUG: 'http2xconnect=1' } : {}),
        MP_CRM_WEB_ADDRESS: address,
        ...(redirectSite
          ? {
              MP_CRM_WEB_REDIRECT_SITE: redirectSite,
              MP_CRM_AUTH_WEB_ORIGIN: origin,
            }
          : {}),
        MP_CRM_WEB_HEALTH_ADDRESS: `http://${healthAddress}`,
        MP_CRM_WEB_API: api,
        MP_CRM_WEB_MODE: vite ? 'development' : 'production',
        MP_CRM_WEB_VITE: vite ?? '127.0.0.1:1',
        MP_CRM_WEB_ROOT: root,
        XDG_CONFIG_HOME: storage,
        XDG_DATA_HOME: storage,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  let logs = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    logs += chunk;
  });
  let startupError;
  child.on('error', (error) => {
    startupError = error;
  });
  const closed = new Promise((resolve) => child.once('close', resolve));
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await closed;
    await rm(storage, { recursive: true, force: true });
  });

  for (let attempt = 0; attempt < 100; attempt++) {
    if (startupError) throw startupError;
    if (child.exitCode !== null)
      assert.fail(`Caddy exited ${child.exitCode}\n${logs}`);
    const status = await fetch(`http://${healthAddress}/ready`, {
      signal: AbortSignal.timeout(250),
    }).catch(() => undefined);
    if (status?.ok) {
      await status.body.cancel();
      return { address, storage, stderr: () => logs };
    }
    await status?.body.cancel();
    await delay(50);
  }
  assert.fail(`Caddy did not become ready\n${logs}`);
}

function installEchoWebSocket(server, handler) {
  server.on('upgrade', (upgrade, socket) => {
    handler(upgrade);
    const accept = createHash('sha1')
      .update(
        `${upgrade.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`,
      )
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.on('data', (frame) => {
      // The fixture only handles one short, masked text frame from the test.
      const payload = frame
        .subarray(6)
        .map((byte, i) => byte ^ frame[2 + (i % 4)]);
      socket.write(Buffer.concat([Buffer.of(0x81, payload.length), payload]));
    });
  });
}

function websocketEcho(base, path, upgrade = 'websocket') {
  return new Promise((resolve, reject) => {
    const client = request(`${base}${path}`, {
      headers: {
        Connection: 'Upgrade',
        Upgrade: upgrade,
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        Origin: base,
        Cookie: 'session=test',
      },
    });
    client.setTimeout(3000, () =>
      client.destroy(new Error('WebSocket handshake timed out')),
    );
    client.on('response', async (response) => {
      for await (const _ of response) {
        /* drain the rejection */
      }
      resolve({ status: response.statusCode });
    });
    client.on('upgrade', (response, socket) => {
      const expected = Buffer.from([0x81, 4, 0x70, 0x69, 0x6e, 0x67]);
      let received = Buffer.alloc(0);
      socket.setTimeout(3000, () =>
        socket.destroy(new Error('WebSocket echo timed out')),
      );
      socket.on('error', reject);
      socket.on('close', () =>
        reject(new Error('WebSocket closed before echo')),
      );
      socket.on('data', (chunk) => {
        received = Buffer.concat([received, chunk]);
        if (received.length < expected.length) return;
        resolve({ status: response.statusCode, received });
        socket.destroy();
      });
      const mask = Buffer.of(1, 2, 3, 4);
      const payload = Buffer.from('ping').map((byte, i) => byte ^ mask[i]);
      socket.write(Buffer.concat([Buffer.of(0x81, 0x84), mask, payload]));
    });
    client.on('error', reject);
    client.end();
  });
}

const backupDiagnosticHeaders = [
  'connection',
  'content-length',
  'content-type',
  'server',
  'transfer-encoding',
  'via',
];

function backupRequest(base, action, { hasSession, expectContinue, trace }) {
  return new Promise((resolve, reject) => {
    let continued = false;
    const client = request(`${base}/api/admin/backup/${action}?verify=1`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/zip',
        'Content-Length': archive.length,
        ...(hasSession ? { Cookie: 'session=test' } : {}),
        ...(expectContinue ? { Expect: '100-continue' } : {}),
      },
    });
    client.setTimeout(4000, () =>
      client.destroy(new Error('Backup request timed out')),
    );
    client.on('error', reject);
    client.on('information', ({ statusCode }) =>
      trace.informationalStatuses.push(statusCode),
    );
    client.once('continue', () => {
      continued = true;
      if (hasSession && !client.writableEnded) client.end(archive);
    });
    client.on('response', async (response) => {
      try {
        let body = '';
        for await (const chunk of response) body += chunk;
        trace.response = {
          status: response.statusCode,
          body: body.slice(0, 512),
          complete: response.complete,
          continued,
          headers: Object.fromEntries(
            backupDiagnosticHeaders
              .filter((name) => response.headers[name] !== undefined)
              .map((name) => [name, response.headers[name]]),
          ),
        };
        resolve({ status: response.statusCode, body, continued });
      } catch (error) {
        reject(error);
      } finally {
        client.destroy();
      }
    });
    if (expectContinue) client.flushHeaders();
    else client.end(archive);
  });
}

test(
  'production serves the built SPA, immutable assets and health without falling back for other requests',
  { timeout: 15000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'mp-crm-caddy-dist-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'assets'));
    await Promise.all([
      writeFile(join(root, 'index.html'), spa),
      writeFile(join(root, 'assets', 'main.abcd.js'), 'export {}'),
      writeFile(join(root, 'assets', 'main.abcd.js.map'), '{}'),
      writeFile(join(root, '.hidden'), 'fixture'),
    ]);
    const { address: base } = await startCaddy(t, {
      api: await unusedAddress(),
      root,
    });
    const health = await fetch(`${base}/__client_health`);
    assert.deepEqual(await health.json(), { status: 'ok', client: 'vue' });
    assert.equal(health.headers.get('cache-control'), 'no-store');

    for (const path of ['/', '/o/Task/42?tab=details']) {
      const response = await fetch(`${base}${path}`, {
        headers: { Accept: 'text/html' },
      });
      assert.equal(response.status, 200);
      assert.equal(await response.text(), spa);
      assert.match(response.headers.get('content-type'), /^text\/html\b/);
      const csp = response.headers.get('content-security-policy');
      for (const directive of [
        "default-src 'self'",
        "script-src 'self' 'wasm-unsafe-eval'",
        "connect-src 'self'",
        "object-src 'none'",
        "frame-ancestors 'none'",
      ]) {
        assert.ok(
          csp
            ?.split(';')
            .map((entry) => entry.trim())
            .includes(directive),
          directive,
        );
      }
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(response.headers.get('x-frame-options'), 'DENY');
      assert.equal(response.headers.get('referrer-policy'), 'same-origin');
    }

    const asset = await fetch(`${base}/assets/main.abcd.js`, {
      method: 'HEAD',
    });
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type'), /javascript/);
    assert.equal(
      asset.headers.get('cache-control'),
      'public, max-age=31536000, immutable',
    );
    assert.equal(await asset.text(), '');

    for (const path of [
      '/assets/missing.js',
      '/assets/missing',
      '/assets/main.abcd.js.map',
      '/.hidden',
      '/missing.txt',
    ]) {
      const response = await fetch(`${base}${path}`, {
        headers: { Accept: 'text/html' },
      });
      assert.equal(response.status, 404, path);
      await response.body.cancel();
    }
    const nonNavigation = await fetch(`${base}/o/Task/42`, {
      headers: { Accept: 'application/json' },
    });
    assert.equal(nonNavigation.status, 404);
    await nonNavigation.body.cancel();
    const post = await fetch(`${base}/o/Task/42`, { method: 'POST' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET, HEAD');
    await post.body?.cancel();

    const unavailable = await fetch(`${base}/api/example`, {
      method: 'POST',
      body: '{}',
    });
    assert.equal(unavailable.status, 502);
    assert.equal(unavailable.headers.get('cache-control'), 'no-store');
    const { error } = await unavailable.json();
    assert.match(error.correlationId, /^[0-9a-f-]{36}$/i);
    assert.equal(error.correlationId, unavailable.headers.get('x-request-id'));
    assert.deepEqual(error, {
      code: 'API_UNAVAILABLE',
      correlationId: error.correlationId,
      humanCode: 'E504',
      message:
        'Backend connection failed; verify the result before retrying a change',
      title: 'Backend connection failed',
      severity: 'error',
      description:
        'The request outcome is unknown. Verify the result before retrying a change.',
    });
  },
);

for (const mode of ['production', 'development']) {
  test(
    `${mode} keeps HTTP, WebSocket, SSE and private-file requests on the backend boundary`,
    { timeout: 15000 },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'mp-crm-caddy-dist-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      await writeFile(join(root, 'index.html'), spa);
      let received;
      let liveUpgrade;
      let viteUpgrade;
      const backend = createServer(async (incoming, response) => {
        if (incoming.url === '/api/live/events') {
          response.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
          });
          response.write('data: ready\n\n');
          return;
        }
        if (incoming.url === attachment) {
          if (incoming.headers.cookie !== 'session=test') {
            response
              .writeHead(403, { 'Content-Type': 'application/json' })
              .end('{"error":{"code":"DENIED"}}');
            return;
          }
          response
            .writeHead(200, {
              'Content-Type': 'application/zip',
              'Content-Disposition': 'attachment; filename="sample.zip"',
              'Content-Length': archive.length,
            })
            .end(archive);
          return;
        }
        let body = '';
        for await (const chunk of incoming) body += chunk;
        received = { headers: incoming.headers, body, path: incoming.url };
        response
          .writeHead(422, {
            'Content-Type': 'application/json',
            'Set-Cookie': ['one=x; HttpOnly', 'two=y; HttpOnly'],
          })
          .end('{"error":{"code":"VALIDATION_ERROR"}}');
      });
      installEchoWebSocket(backend, (upgrade) => {
        liveUpgrade = upgrade;
      });
      const api = await listen(t, backend);

      let vite;
      if (mode === 'development') {
        const viteFixture = createServer((incoming, response) => {
          response
            .writeHead(200, {
              'Content-Type': 'text/plain; charset=utf-8',
              'X-Content-Type-Options': 'nosniff',
            })
            .end(`Vite ${incoming.url}`);
        });
        installEchoWebSocket(viteFixture, (upgrade) => {
          viteUpgrade = upgrade;
        });
        vite = await listen(t, viteFixture);
      }
      const { address: base } = await startCaddy(t, { api, vite, root });

      const response = await fetch(`${base}/api/example?x=1`, {
        method: 'POST',
        headers: {
          Origin: base,
          'X-CSRF-Token': 'csrf',
          Cookie: 'session=test',
          'Content-Type': 'application/json',
          'X-Forwarded-Host': 'untrusted.invalid',
          Forwarded: 'host=untrusted.invalid',
        },
        body: '{"value":1}',
      });
      assert.equal(response.status, 422);
      assert.deepEqual(await response.json(), {
        error: { code: 'VALIDATION_ERROR' },
      });
      assert.deepEqual(response.headers.getSetCookie(), [
        'one=x; HttpOnly',
        'two=y; HttpOnly',
      ]);
      assert.equal(received.path, '/api/example?x=1');
      assert.equal(received.body, '{"value":1}');
      assert.equal(received.headers.origin, base);
      assert.equal(received.headers.host, api);
      assert.equal(received.headers['x-csrf-token'], 'csrf');
      assert.equal(received.headers.cookie, 'session=test');
      assert.equal(received.headers.forwarded, undefined);
      assert.equal(received.headers['x-forwarded-host'], undefined);

      const events = await fetch(`${base}/api/live/events`, {
        signal: AbortSignal.timeout(3000),
      });
      assert.equal(events.headers.get('content-type'), 'text/event-stream');
      const reader = events.body.getReader();
      try {
        const { value, done } = await reader.read();
        assert.equal(done, false);
        assert.equal(Buffer.from(value).toString(), 'data: ready\n\n');
      } finally {
        await reader.cancel();
      }

      assert.deepEqual(await websocketEcho(base, '/api/live?fieldRecords=1'), {
        status: 101,
        received: Buffer.from([0x81, 4, 0x70, 0x69, 0x6e, 0x67]),
      });
      assert.equal(liveUpgrade.url, '/api/live?fieldRecords=1');
      assert.equal(liveUpgrade.headers.cookie, 'session=test');
      assert.equal(liveUpgrade.headers.origin, base);
      assert.equal(liveUpgrade.headers.host, api);
      assert.equal(
        (await websocketEcho(base, '/api/live', 'WebSocket')).status,
        101,
      );
      assert.deepEqual(await websocketEcho(base, '/api/example'), {
        status: 400,
      });

      const denied = await fetch(`${base}${attachment}`, {
        headers: { Accept: 'text/html' },
      });
      assert.equal(denied.status, 403);
      assert.deepEqual(await denied.json(), { error: { code: 'DENIED' } });
      const download = await fetch(`${base}${attachment}`, {
        headers: { Cookie: 'session=test' },
      });
      assert.equal(download.status, 200);
      assert.equal(
        download.headers.get('content-disposition'),
        'attachment; filename="sample.zip"',
      );
      assert.equal(
        createHash('sha256')
          .update(Buffer.from(await download.arrayBuffer()))
          .digest('hex'),
        archiveChecksum,
      );

      if (mode === 'development') {
        const page = await fetch(`${base}/o/Task/42`, {
          headers: { Accept: 'text/html' },
        });
        assert.equal(
          page.headers.get('content-type'),
          'text/plain; charset=utf-8',
        );
        assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(await page.text(), 'Vite /o/Task/42');
        assert.deepEqual(await websocketEcho(base, '/?token=hmr-test'), {
          status: 101,
          received: Buffer.from([0x81, 4, 0x70, 0x69, 0x6e, 0x67]),
        });
        assert.equal(viteUpgrade.url, '/?token=hmr-test');
      } else {
        assert.deepEqual(await websocketEcho(base, '/'), { status: 400 });
      }
    },
  );
}

test(
  'backup preview and restore wait for upstream authorization before streaming',
  { timeout: 15000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'mp-crm-caddy-dist-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'index.html'), spa);
    const uploads = [];
    const upstream = [];
    function trackUpstream(incoming, response, event) {
      const entry = {
        event,
        method: incoming.method,
        path: incoming.url,
        hasTestSession: incoming.headers.cookie === 'session=test',
        expectsContinue: incoming.headers.expect === '100-continue',
        requestEnded: false,
        requestClosed: false,
        responseFinished: false,
        responseClosed: false,
      };
      upstream.push(entry);
      incoming.once('end', () => {
        entry.requestEnded = true;
      });
      incoming.once('close', () => {
        entry.requestClosed = true;
      });
      response.once('finish', () => {
        entry.responseFinished = true;
      });
      response.once('close', () => {
        entry.responseClosed = true;
      });
      return entry;
    }
    const backend = createServer((incoming, response) => {
      trackUpstream(incoming, response, 'request').status = 500;
      response
        .writeHead(500)
        .end('Expected an upstream 100 Continue handshake');
    });
    backend.on('checkContinue', async (incoming, response) => {
      const entry = trackUpstream(incoming, response, 'checkContinue');
      const upload = { path: incoming.url, earlyBytes: 0 };
      entry.upload = upload;
      uploads.push(upload);
      let authorized = false;
      let size = 0;
      const hash = createHash('sha256');
      incoming.on('data', (chunk) => {
        if (!authorized) upload.earlyBytes += chunk.length;
        size += chunk.length;
        hash.update(chunk);
      });
      incoming.on('error', () => {});
      await delay(60);
      if (incoming.headers.cookie !== 'session=test') {
        entry.status = 401;
        response
          .writeHead(401, {
            // Match Uvicorn's upstream behavior: mirror a request's close option.
            Connection:
              incoming.headers.connection === 'close' ? 'close' : 'keep-alive',
            'Content-Length': Buffer.byteLength('Unauthorized'),
          })
          .end('Unauthorized');
        return;
      }
      authorized = true;
      entry.continued = true;
      response.writeContinue();
      incoming.on('end', () => {
        entry.status = 200;
        response.end(JSON.stringify({ size, checksum: hash.digest('hex') }));
      });
    });
    const { address: base, stderr } = await startCaddy(t, {
      api: await listen(t, backend),
      root,
    });
    const requests = [];
    const runBackup = (action, hasSession, expectContinue) => {
      const phase = hasSession ? 'allowed' : 'denied';
      const expect = expectContinue ? 'Expect' : 'no Expect';
      const trace = {
        method: 'POST',
        scenario: `${action} / ${expect} / ${phase}`,
        informationalStatuses: [],
      };
      requests.push(trace);
      return backupRequest(base, action, { hasSession, expectContinue, trace });
    };
    try {
      for (const action of ['preview', 'restore']) {
        for (const expectContinue of [false, true]) {
          const denied = await runBackup(action, false, expectContinue);
          assert.equal(denied.status, 401);
          assert.equal(denied.body, 'Unauthorized');
          const accepted = await runBackup(action, true, expectContinue);
          assert.equal(accepted.status, 200);
          if (expectContinue) assert.equal(accepted.continued, true);
          assert.deepEqual(JSON.parse(accepted.body), {
            size: archive.length,
            checksum: archiveChecksum,
          });
        }
      }
      assert.deepEqual(
        uploads,
        ['preview', 'restore'].flatMap((action) =>
          Array.from({ length: 4 }, () => ({
            path: `/api/admin/backup/${action}?verify=1`,
            earlyBytes: 0,
          })),
        ),
      );
    } catch (error) {
      t.diagnostic(JSON.stringify({ requests, upstream }, null, 2));
      t.diagnostic(`Caddy stderr:
${stderr().slice(-12000)}`);
      throw error;
    }
  },
);

test(
  'an archive upload is withheld when upstream authorization stalls',
  { timeout: 15000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'mp-crm-caddy-stalled-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const config = join(root, 'Caddyfile');
    const source = (await readFile(caddyfile, 'utf8'))
      .replace('read_timeout 120s', 'read_timeout 500ms')
      .replace('expect_continue_timeout 5m', 'expect_continue_timeout 2s');
    await writeFile(config, source);

    let sawContinue = false;
    let upstreamBytes = 0;
    const backend = createServer();
    backend.on('checkContinue', (incoming) => {
      sawContinue = true;
      incoming.on('data', (chunk) => {
        upstreamBytes += chunk.length;
      });
    });
    const { address: base } = await startCaddy(t, {
      api: await listen(t, backend),
      root,
      config,
    });
    const response = await fetch(`${base}/api/admin/backup/preview`, {
      method: 'POST',
      body: archive,
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.code, 'API_UNAVAILABLE');
    assert.ok(sawContinue, 'upstream received the archive request headers');
    assert.equal(upstreamBytes, 0);
  },
);

test(
  'the HTTPS site redirects HTTP, serves the SPA and restricts HTTP/2 WebSocket routing',
  {
    timeout: 15000,
  },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'mp-crm-caddy-tls-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const root = join(directory, 'dist');
    await mkdir(root);
    await writeFile(join(root, 'index.html'), spa);

    const httpAddress = await unusedAddress();
    const httpPort = httpAddress.split(':')[1];
    const httpsPort = (await unusedAddress()).split(':')[1];
    const config = join(directory, 'Caddyfile');
    // Use the deployment routes with temporary ports, storage and local trust.
    const source = (await readFile(caddyfile, 'utf8'))
      .replace(/\bhttp_port \d+/, `http_port ${httpPort}`)
      .replace(/\bhttps_port \d+/, `https_port ${httpsPort}`)
      .replace(
        /^{\s*\n/,
        '{\n\tskip_install_trust\n\tdefault_bind 127.0.0.1\n',
      );
    await writeFile(config, source);
    const backendPaths = [];
    const backend = createServer();
    installEchoWebSocket(backend, (upgrade) => backendPaths.push(upgrade.url));
    const { storage } = await startCaddy(t, {
      api: await listen(t, backend),
      root,
      site: 'localhost',
      redirectSite: `http://localhost:${httpPort}`,
      origin: `https://localhost:${httpsPort}`,
      config,
      extendedConnect: true,
    });

    const redirect = await fetch(`http://localhost:${httpPort}/o/Task/42?x=1`, {
      redirect: 'manual',
    });
    assert.equal(redirect.status, 308);
    assert.equal(
      redirect.headers.get('location'),
      `https://localhost:${httpsPort}/o/Task/42?x=1`,
    );
    await redirect.body.cancel();

    const ca = await readFile(
      join(storage, 'caddy/pki/authorities/local/root.crt'),
    );
    const fetchPage = () =>
      new Promise((resolve, reject) => {
        httpsGet(
          {
            host: '127.0.0.1',
            servername: 'localhost',
            port: Number(httpsPort),
            headers: { Host: 'localhost', Accept: 'text/html' },
            path: '/o/Task/42?x=1',
            ca,
            signal: AbortSignal.timeout(3000),
          },
          async (response) => {
            try {
              let body = '';
              for await (const chunk of response) body += chunk;
              resolve({ status: response.statusCode, body });
            } catch (error) {
              reject(error);
            }
          },
        ).on('error', reject);
      });

    // Caddy issues the leaf certificate asynchronously after starting HTTP.
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        assert.deepEqual(await fetchPage(), { status: 200, body: spa });
        break;
      } catch (error) {
        if (error.code !== 'EPROTO' || attempt === 19) throw error;
        await delay(50);
      }
    }

    const client = connect(`https://localhost:${httpsPort}`, { ca });
    t.after(() => client.destroy());
    const [remoteSettings] = await once(client, 'remoteSettings');
    assert.ok(remoteSettings.enableConnectProtocol);
    async function upgradeStatus(path) {
      const stream = client.request({
        ':method': 'CONNECT',
        ':protocol': 'websocket',
        ':path': path,
        'sec-websocket-version': '13',
      });
      try {
        const [headers] = await once(stream, 'response');
        return headers[':status'];
      } finally {
        stream.close();
      }
    }
    assert.equal(await upgradeStatus('/api/example'), 400);
    assert.equal(await upgradeStatus('/api/live'), 200);
    assert.deepEqual(backendPaths, ['/api/live']);
  },
);
