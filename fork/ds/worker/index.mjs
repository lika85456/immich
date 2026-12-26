import { createServer, request } from 'node:http';
import { pipeline } from 'node:stream/promises';

const hopHeaders = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];
const delegates = ['x-immich-object-key', 'x-immich-delegate-media'];

function endToEnd(input) {
  const headers = { ...input };
  for (const name of [...hopHeaders, ...delegates, ...(input.connection || '').toLowerCase().split(',')]) {
    delete headers[name.trim()];
  }
  for (const name of Object.keys(headers)) {
    if (name.startsWith('x-ds-')) {
      delete headers[name];
    }
  }
  return headers;
}

function coreRequest(core, req, upgrade = false) {
  const headers = endToEnd(req.headers);
  delete headers.host;
  headers['x-ds-host'] = req.headers.host;
  headers['x-forwarded-proto'] = 'https';
  headers['x-forwarded-host'] = req.headers.host;
  if (upgrade) {
    headers.upgrade = 'websocket';
    headers.connection = 'Upgrade';
  } else if (req.method === 'GET' || req.method === 'HEAD') {
    headers['x-immich-delegate-media'] = '1';
  }
  const multipart = /^multipart\/form-data\b/i.test(headers['content-type'] ?? '');
  return request(core, { method: req.method, path: '/main' + req.url, headers, agent: multipart ? false : undefined });
}

function mediaReader(binding) {
  let bucket;
  return async (encoded, req, res, headers) => {
    const key = decodeURIComponent(encoded);
    const parts = key.split('/');
    if (
      !['upload', 'library', 'thumbs', 'encoded-video', 'profile', 'backups'].includes(parts[0]) ||
      parts.some((part) => !part || part === '.' || part === '..' || part.includes('\\'))
    ) {
      throw new Error('Invalid delegated object');
    }
    bucket ??= fetch(binding + '/.ds/info', { signal: AbortSignal.timeout(10_000), redirect: 'error' })
      .then(async (response) => {
        if (response.ok) {
          const info = await response.json();
          if (info.bucket) {
            return encodeURIComponent(info.bucket);
          }
        }
        throw new Error('Media binding unavailable');
      })
      .catch((error) => {
        bucket = undefined;
        throw error;
      });
    const path = '/' + (await bucket) + '/' + parts.map(encodeURIComponent).join('/');
    const conditions = {};
    for (const name of ['range', 'if-none-match', 'if-modified-since', 'if-match']) {
      if (req.headers[name]) {
        conditions[name] = req.headers[name];
      }
    }
    const get = (requestHeaders) =>
      new Promise((resolve, reject) => {
        const read = request(binding, { path, method: req.method, headers: requestHeaders }, resolve);
        const abort = () => read.destroy();
        res.once('close', abort);
        read.once('close', () => res.off('close', abort));
        read.on('error', reject);
        read.end();
      });
    let media = await get(conditions);
    const validator = req.headers['if-range'];
    if (
      [206, 416].includes(media.statusCode) &&
      validator &&
      validator !== media.headers.etag &&
      validator !== media.headers['last-modified']
    ) {
      media.destroy();
      delete conditions.range;
      media = await get(conditions);
    }
    delete headers['content-encoding'];
    for (const name of ['accept-ranges', 'content-length', 'content-range', 'etag', 'last-modified']) {
      delete headers[name];
      if (media.headers[name] !== undefined) {
        headers[name] = media.headers[name];
      }
    }
    if (media.statusCode !== 200 && media.statusCode !== 206) {
      media.resume();
      delete headers['content-length'];
      res.writeHead([304, 404, 412, 416].includes(media.statusCode) ? media.statusCode : 502, headers);
      res.end();
      return;
    }
    res.writeHead(media.statusCode, headers);
    await pipeline(media, res);
  };
}

export function gateway(core, binding) {
  const readMedia = mediaReader(binding);
  const server = createServer({ requestTimeout: 600_000 }, (req, res) => {
    if (!req.url.startsWith('/') || !req.headers.host) {
      res.writeHead(400).end();
      return;
    }
    const fail = () => {
      if (res.headersSent) {
        res.destroy();
      } else {
        res.writeHead(502, { 'cache-control': 'no-store' }).end('Immich is temporarily unavailable');
      }
    };
    const upstream = coreRequest(core, req);
    res.on('close', () => {
      if (!res.writableFinished) {
        upstream.destroy();
      }
    });
    upstream.on('error', fail);
    upstream.on('response', (response) => {
      if (!req.complete) {
        req.unpipe(upstream);
        req.resume();
        response.once('end', () => upstream.destroy());
      }
      const headers = endToEnd(response.headers);
      const key = response.headers['x-immich-object-key'];
      if (key && response.statusCode === 200 && (req.method === 'GET' || req.method === 'HEAD')) {
        response.resume();
        void readMedia(key, req, res, headers).catch(fail);
        return;
      }
      res.writeHead(response.statusCode, headers);
      void pipeline(response, res).catch(fail);
    });
    req.on('error', () => upstream.destroy());
    req.pipe(upstream);
  });
  server.on('upgrade', (req, socket, head) => {
    if (req.headers.upgrade?.toLowerCase() !== 'websocket' || !req.url.startsWith('/') || !req.headers.host) {
      socket.destroy();
      return;
    }
    const upstream = coreRequest(core, req, true);
    socket.on('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
    upstream.on('response', (response) => {
      response.resume();
      socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    });
    upstream.on('upgrade', (response, target, first) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\n');
      for (let i = 0; i < response.rawHeaders.length; i += 2) {
        socket.write(response.rawHeaders[i] + ': ' + response.rawHeaders[i + 1] + '\r\n');
      }
      socket.write('\r\n');
      if (head.length) {
        target.write(head);
      }
      if (first.length) {
        socket.write(first);
      }
      target.on('error', () => socket.destroy());
      socket.on('close', () => target.destroy());
      target.on('close', () => socket.destroy());
      target.pipe(socket).pipe(target);
    });
    upstream.end();
  });
  return server;
}

if (import.meta.main) {
  gateway(process.env.IMMICH_CORE, process.env.IMMICH_MEDIA_BUCKET).listen(Number(process.env.PORT), '0.0.0.0');
}
