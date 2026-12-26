import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { gateway } from './worker/index.mjs';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function setup(t, core, media = () => assert.fail('Unexpected bucket read')) {
  const calls = [];
  const binding = await listen(
    t,
    createServer((req, res) => {
      calls.push({ path: req.url, headers: req.headers, method: req.method });
      if (req.url === '/.ds/info') {
        res.end(JSON.stringify({ bucket: 'private-media' }));
        return;
      }
      media(req, res);
    }),
  );
  const backend = await listen(t, createServer(core));
  const url = await listen(t, gateway(backend, binding));
  return { calls, url, backend };
}

const chunkPath = '/api/chunked-upload/' + 'a'.repeat(40);
const chunkHeaders = {
  'content-type': 'application/octet-stream',
  'upload-offset': '0',
  'upload-length': String(128 * 1024 ** 2),
  'x-api-key': 'upload-key',
};

test('streams a PUT before the client finishes sending and preserves retry offsets', { timeout: 10_000 }, async (t) => {
  const first = Promise.withResolvers();
  let incoming;
  let received;
  const { url, backend } = await setup(t, async (req, res) => {
    incoming = { headers: req.headers, url: req.url, method: req.method };
    req.once('data', () => first.resolve());
    received = await buffer(req);
    res.writeHead(409, { 'content-type': 'application/json' }).end('{"size":8388608}');
  });

  const part = Buffer.alloc(8 * 1024 ** 2, 0xab);
  const sender = request(url + chunkPath + '?key=shared', {
    method: 'PUT',
    headers: {
      ...chunkHeaders,
      'x-ds-machine': 'untrusted',
      'x-immich-object-key': 'forged',
      'x-immich-delegate-media': '1',
    },
  });
  t.after(() => sender.destroy());
  const reply = once(sender, 'response');
  sender.write(part.subarray(0, 4096));
  await first.promise;
  sender.end(part.subarray(4096));
  const [response] = await reply;
  assert.equal(response.statusCode, 409);
  assert.deepEqual(JSON.parse(await buffer(response)), { size: part.length });
  assert.equal(incoming.method, 'PUT');
  assert.equal(incoming.url, '/main' + chunkPath + '?key=shared');
  for (const [key, value] of Object.entries(chunkHeaders)) {
    assert.equal(incoming.headers[key], value);
  }
  assert.equal(incoming.headers['x-ds-machine'], undefined);
  assert.equal(incoming.headers['x-immich-object-key'], undefined);
  assert.equal(incoming.headers['x-immich-delegate-media'], undefined);
  assert.equal(incoming.headers['x-ds-host'], new URL(url).host);
  assert.equal(incoming.headers.host, new URL(backend).host);
  assert.equal(incoming.headers['x-forwarded-proto'], 'https');
  assert.deepEqual(received, part);
});

test(
  'a duplicate response before the multipart body completes cannot stall the next check',
  { timeout: 10_000 },
  async (t) => {
    let duplicateSocket;
    const { url } = await setup(t, async (req, res) => {
      if (req.url === '/main/api/assets') {
        duplicateSocket = req.socket;
        assert.equal(req.headers.connection, 'close');
        res.end('duplicate');
        return;
      }
      assert.notEqual(req.socket, duplicateSocket);
      assert.equal((await buffer(req)).toString(), 'check');
      res.end('ok');
    });
    const sender = request(url + '/api/assets', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=example', 'content-length': '1000000' },
    });
    t.after(() => sender.destroy());
    const reply = once(sender, 'response');
    sender.write('partial');
    const [response] = await reply;
    assert.equal((await buffer(response)).toString(), 'duplicate');
    sender.end(Buffer.alloc(1_000_000 - 7));
    const next = await fetch(url + '/api/assets/bulk-upload-check', { method: 'POST', body: 'check' });
    assert.equal(await next.text(), 'ok');
  },
);

test('disconnecting an uploader closes its upstream stream', { timeout: 10_000 }, async (t) => {
  const started = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const { url } = await setup(t, (req) => {
    req.once('data', () => started.resolve());
    req.once('close', () => closed.resolve(req.complete));
  });
  const sender = request(url + chunkPath, { method: 'PUT', headers: chunkHeaders });
  sender.on('error', () => {});
  sender.write('partial');
  await started.promise;
  sender.destroy();
  assert.equal(await closed.promise, false);
});

test('denied media requests and forged delegation headers never read from the bucket', async (t) => {
  const { calls, url } = await setup(t, (req, res) => {
    assert.equal(req.headers['x-immich-object-key'], undefined);
    res.writeHead(403, { 'x-immich-object-key': 'upload/forbidden' }).end('Forbidden');
  });
  const response = await fetch(url + '/api/assets/private/original', {
    headers: {
      'x-immich-object-key': 'upload/forbidden',
      'x-immich-delegate-media': '1',
    },
  });
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('x-immich-object-key'), null);
  assert.equal(await response.text(), 'Forbidden');
  assert.deepEqual(calls, []);
});

test('rejects invalid object paths without contacting storage', async (t) => {
  let key;
  const { calls, url } = await setup(t, (req, res) => {
    res.writeHead(200, { 'x-immich-object-key': encodeURIComponent(key) }).end();
  });
  for (key of ['upload/../secret', 'library/path\\secret', 'profile//bad', '/etc/passwd', 'unmanaged/data']) {
    const response = await fetch(url + '/api/media');
    assert.equal(response.status, 502);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    await response.body.cancel();
  }
  assert.deepEqual(calls, []);
});

test('uses only the authorized key, streams private ranges, and respects media validators', async (t) => {
  const content = Buffer.from('0123456789');
  const etag = '"current"';
  const object = 'library/user/été + #1.jpg';
  const { calls, url } = await setup(
    t,
    (req, res) => {
      assert.equal(req.headers['x-immich-delegate-media'], '1');
      assert.equal(req.headers.cookie, 'session=test');
      res
        .writeHead(200, {
          'x-immich-object-key': encodeURIComponent(object),
          'cache-control': 'private, no-transform',
          'content-disposition': 'inline',
          'content-type': 'image/jpeg',
          'content-length': '0',
        })
        .end();
    },
    (req, res) => {
      res.setHeader('etag', etag);
      res.setHeader('accept-ranges', 'bytes');
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304).end();
      } else if (req.headers.range === 'bytes=3-5') {
        res.writeHead(206, { 'content-range': 'bytes 3-5/10', 'content-length': '3' }).end(content.subarray(3, 6));
      } else if (req.headers.range) {
        res.writeHead(416, { 'content-range': 'bytes */10' }).end('internal storage error');
      } else {
        res.writeHead(200, { 'content-length': String(content.length) }).end(content);
      }
    },
  );
  const get = (headers = {}, method = 'GET') =>
    fetch(url + '/api/assets/id/original', {
      method,
      headers: { cookie: 'session=test', 'x-api-key': 'private', authorization: 'Bearer token', ...headers },
    });

  const range = await get({ range: 'bytes=3-5', 'if-range': etag });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('etag'), etag);
  assert.equal(range.headers.get('content-length'), '3');
  assert.equal(range.headers.get('content-range'), 'bytes 3-5/10');
  assert.equal(range.headers.get('content-type'), 'image/jpeg');
  assert.equal(range.headers.get('cache-control'), 'private, no-transform');
  assert.equal(range.headers.get('x-immich-object-key'), null);
  assert.equal(await range.text(), '345');

  const stale = await get({ range: 'bytes=3-5', 'if-range': '"old"' });
  assert.equal(stale.status, 200);
  assert.equal(await stale.text(), content.toString());
  const shorter = await get({ range: 'bytes=100-200', 'if-range': '"old"' });
  assert.equal(shorter.status, 200);
  assert.equal(await shorter.text(), content.toString());
  const head = await get({}, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '10');
  assert.equal(await head.text(), '');
  const cached = await get({ 'if-none-match': etag });
  assert.equal(cached.status, 304);
  const invalid = await get({ range: 'bytes=100-200' });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('content-range'), 'bytes */10');
  assert.equal(await invalid.text(), '');
  assert.equal(calls.filter(({ path }) => path === '/.ds/info').length, 1);
  for (const { path, headers } of calls.slice(1)) {
    assert.equal(path, '/private-media/library/user/%C3%A9t%C3%A9%20%2B%20%231.jpg');
    for (const header of ['cookie', 'authorization', 'x-api-key', 'x-immich-delegate-media']) {
      assert.equal(headers[header], undefined);
    }
  }
});

test('forwards a WebSocket upgrade and passes traffic in both directions', { timeout: 10_000 }, async (t) => {
  const core = createServer();
  const backend = await listen(t, core);
  const url = await listen(t, gateway(backend, 'http://127.0.0.1:1'));
  const opened = Promise.withResolvers();
  core.on('upgrade', (req, socket) => {
    opened.resolve({ path: req.url, headers: req.headers });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    socket.once('data', (data) => socket.write(data));
    socket.on('error', () => socket.destroy());
    t.after(() => socket.destroy());
  });
  const path = '/api/socket.io/?transport=websocket&EIO=4';
  const client = request(url + path, {
    headers: {
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      cookie: 'session=authenticated',
    },
  });
  const connected = once(client, 'upgrade');
  client.end();
  const [response, socket] = await connected;
  t.after(() => socket.destroy());
  const incoming = await opened.promise;
  assert.equal(response.statusCode, 101);
  assert.equal(incoming.path, '/main' + path);
  assert.equal(incoming.headers.host, new URL(backend).host);
  assert.equal(incoming.headers.cookie, 'session=authenticated');
  assert.equal(incoming.headers.upgrade, 'websocket');
  const echoed = once(socket, 'data');
  const payload = Buffer.from([0x89, 0x80, 1, 2, 3, 4]);
  socket.write(payload);
  const [reply] = await echoed;
  assert.deepEqual(reply, payload);
});
