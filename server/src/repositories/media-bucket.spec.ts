import { imageDimensions } from '@immich/native-core';
import express from 'express';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import request from 'supertest';
import { vi } from 'vitest';
import { CacheControl, Colorspace, ImageEffort, ImageFormat } from 'src/enum.js';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaBucket } from 'src/repositories/media-bucket.js';

describe(MediaBucket.name, () => {
  let server: Server;
  let root: string;
  let bucket: MediaBucket;
  let source: string;
  let reads: number;
  let attempts: number;
  let failures: Array<number | 'disconnect'>;
  const objects = new Map<string, { bytes: Buffer; mtime: string; etag: string }>();

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'immich-bucket-'));
    source = join(root, 'upload', 'user', '01', '02', 'asset.jpg');
    reads = 0;
    attempts = 0;
    failures = [];
    objects.clear();
    server = createServer((req, res) => {
      const handle = async () => {
        const url = new URL(req.url!, 'http://localhost');
        if (url.pathname === '/.ds/info') {
          return res.end(JSON.stringify({ bucket: 'photos' }));
        }
        if (url.searchParams.get('list-type') === '2') {
          const prefix = url.searchParams.get('prefix')!;
          const token = Number(url.searchParams.get('continuation-token'));
          const keys = objects
            .keys()
            .filter((key) => key.startsWith(prefix))
            .toArray();
          const truncated = token + 1 < keys.length;
          const key = keys[token]?.replaceAll('&', '&amp;');
          return res.end(
            `<ListBucketResult><IsTruncated>${truncated}</IsTruncated><NextContinuationToken>${token + 1}</NextContinuationToken>${key ? `<Contents><Key>${key}</Key></Contents>` : ''}</ListBucketResult>`,
          );
        }
        if (!url.pathname.startsWith('/photos/')) {
          return res.writeHead(400).end();
        }
        const key = decodeURIComponent(url.pathname.slice('/photos/'.length));
        const object = objects.get(key);
        attempts++;
        const failure = failures.shift();
        if (failure) {
          await buffer(req);
          if (failure === 'disconnect') {
            return res.destroy();
          }
          return res.writeHead(failure).end('temporary failure');
        }
        if (req.method === 'PUT') {
          if (key.endsWith('/fail')) {
            return res.writeHead(503).end();
          }
          if (req.headers['if-match'] && req.headers['if-match'] !== object?.etag) {
            return res.writeHead(412).end();
          }
          if (object && req.headers['if-none-match'] === '*') {
            return res.writeHead(412).end();
          }
          const src = req.headers['x-amz-copy-source'];
          if (typeof src === 'string') {
            const from = objects.get(decodeURIComponent(src.slice('/photos/'.length)));
            if (!from) {
              return res.writeHead(404).end();
            }
            objects.set(key, from);
            return res.end('<CopyObjectResult/>');
          }
          const bytes = await buffer(req);
          const etag = '"' + createHash('md5').update(bytes).digest('hex') + '"';
          objects.set(key, { bytes, mtime: String(req.headers['x-amz-meta-mtime']), etag });
          return res.end();
        }
        if (req.method === 'DELETE') {
          objects.delete(key);
          return res.writeHead(204).end();
        }
        if (!object) {
          return res.writeHead(404).end();
        }
        if (req.headers['if-match'] && req.headers['if-match'] !== object.etag) {
          return res.writeHead(412).end();
        }
        if (req.method === 'GET') {
          reads++;
        }
        if (req.headers['if-none-match'] === object.etag) {
          return res.writeHead(304).end();
        }
        const range = req.headers.range?.match(/^bytes=(\d+)-(\d+)$/);
        if (range) {
          const start = Number(range[1]);
          const end = Number(range[2]);
          if (start >= object.bytes.length) {
            res.setHeader('content-range', `bytes */${object.bytes.length}`);
            return res.writeHead(416).end();
          }
          res.setHeader('content-range', `bytes ${start}-${end}/${object.bytes.length}`);
          res.setHeader('content-length', end - start + 1);
          return res.writeHead(206).end(object.bytes.subarray(start, end + 1));
        }
        res.setHeader('content-length', object.bytes.length);
        res.setHeader('etag', object.etag);
        res.setHeader('x-amz-meta-mtime', object.mtime);
        res.end(object.bytes);
      };
      void handle().catch((error) => res.destroy(error));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}/`;
    bucket = new MediaBucket(base, root, 6);
    await bucket.initialize();
    vi.resetModules();
    vi.stubEnv('IMMICH_MEDIA_BUCKET', base);
    vi.stubEnv('IMMICH_MEDIA_LOCATION', root);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(root, { force: true, recursive: true });
  });

  const logger = { setContext: vi.fn(), debug: vi.fn(), error: vi.fn() } as unknown as LoggingRepository;

  it(
    'processes a cold original with the native decoder and publishes the derivative before returning',
    { timeout: 30_000 },
    async () => {
      const { MediaRepository } = await import('src/repositories/media.repository.js');
      const { StorageRepository } = await import('src/repositories/storage.repository.js');
      const storage = new StorageRepository(logger);
      const media = new MediaRepository(logger);
      const original = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect width="48" height="48" fill="red"/></svg>',
      );
      await storage.createFile(source, original);
      using input = await media.decodeImage(source, { profile: Colorspace.Srgb, strict: true });
      const output = join(root, 'thumbs', 'asset.jpeg');
      await media.generateThumbnail(
        input,
        {
          size: 12,
          format: ImageFormat.Jpeg,
          quality: 80,
          effort: ImageEffort.Medium,
          progressive: false,
          decodingTier: 0,
        },
        output,
      );
      await expect(readFile(output)).rejects.toMatchObject({ code: 'ENOENT' });
      const metadata = await imageDimensions(await storage.readFile(output));
      expect(metadata).toMatchObject({ width: 12, height: 12 });
      const target = join(root, 'library', 'moved.jpeg');
      await storage.rename(source, target);
      expect(await storage.checkFileExists(source)).toBe(false);
      expect(await storage.checkFileExists(target)).toBe(true);
      const slice = await storage.readFile(target, { buffer: Buffer.alloc(5), position: 3, length: 5 });
      expect(slice).toEqual(original.subarray(3, 8));
      const zip = storage.createZipStream();
      zip.addFile(target, 'untouched.jpg');
      zip.addFile(output, 'preview.jpg');
      const archive = buffer(zip.stream);
      await zip.finalize();
      const bytes = await archive;
      expect(bytes.includes(original)).toBe(true);
      expect(bytes.includes(Buffer.from('preview.jpg'))).toBe(true);
      await storage.unlink(target);
      expect(await storage.checkFileExists(target)).toBe(false);
    },
  );

  it(
    'serves conditional, range and HEAD requests and only delegates after authorization',
    { timeout: 30_000 },
    async () => {
      const { sendFile } = await import('src/utils/file.js');
      const app = express();
      const path = join(root, 'library', 'a + b.jpg');
      await bucket.put(path, Buffer.from('abcdefgh'));
      app.use((req, res, next) =>
        sendFile(
          res,
          next,
          () => {
            if (req.path !== '/file') {
              throw new Error('Denied');
            }
            return {
              path,
              contentType: 'image/jpeg',
              fileName: 'a + b.jpg',
              cacheControl: CacheControl.PrivateWithCache,
            };
          },
          logger,
        ),
      );
      const response = await request(app).get('/file').expect(200).expect('Content-Length', '8');
      expect(response.body).toEqual(Buffer.from('abcdefgh'));
      await request(app).head('/file').expect(200).expect('Content-Length', '8');
      await request(app).get('/file').set('If-None-Match', response.headers.etag).expect(304);
      const partial = await request(app)
        .get('/file')
        .set('Range', 'bytes=1-3')
        .expect(206)
        .expect('Content-Range', 'bytes 1-3/8');
      expect(partial.body).toEqual(Buffer.from('bcd'));
      await request(app).get('/file').set('Range', 'bytes=10-11').expect(416).expect('Content-Range', 'bytes */8');
      const previous = reads;
      const delegated = await request(app).get('/file').set('X-Immich-Delegate-Media', '1').expect(200);
      expect(delegated.headers['x-immich-object-key']).toBe(encodeURIComponent('library/a + b.jpg'));
      expect(delegated.headers['content-type']).toContain('image/jpeg');
      expect(delegated.headers['cache-control']).toContain('private');
      expect(delegated.headers['content-disposition']).toContain('a%20%2B%20b.jpg');
      expect(reads).toBe(previous);
      const denied = await request(app).get('/denied').set('X-Immich-Delegate-Media', '1').expect(404);
      expect(denied.headers).not.toHaveProperty('x-immich-object-key');
    },
  );

  it('keeps external files, chunk staging, temporary backups and HLS sessions local', () => {
    for (const key of [
      '../other/library/file.jpg',
      'upload/user/chunked/file.part',
      'backups/db.sql.gz.tmp',
      'encoded-video/user/ab/cd/session/0/seg_1.m4s',
    ]) {
      expect(bucket.manages(join(root, key))).toBe(false);
      expect(() => bucket.key(join(root, key))).toThrow();
    }
    for (const key of [
      'library/user/foo.jpg',
      'thumbs/user/foo.webp',
      'encoded-video/user/ab/cd/video.mp4',
      'backups/db.sql.gz',
      'profile/avatar.jpg',
      'upload/.immich',
    ]) {
      expect(bucket.key(join(root, key))).toBe(key);
    }
    expect(() => new MediaBucket('http://localhost', '/')).toThrow();
  });

  it('publishes the staged file, retains its original timestamp, and streams a cold read', async () => {
    const staged = join(root, 'staged');
    const data = Buffer.alloc(1024 * 1024, 17);
    const mtime = new Date('2024-01-02T03:04:05.678Z');
    await writeFile(staged, data);
    await bucket.publish(source, staged, mtime);
    await expect(readFile(staged)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await bucket.stat(source)).toMatchObject({ size: data.length, mtime });
    const downloaded = await buffer(bucket.stream(source));
    expect(downloaded.equals(data)).toBe(true);
    await expect(bucket.put(source, Buffer.of(0), mtime, { ifNoneMatch: '*' })).rejects.toMatchObject({
      code: 'EEXIST',
    });
    await bucket.delete(source);
    expect(await bucket.exists(source)).toBe(false);
    await expect(bucket.stat(source)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('replays a disk-backed upload after a 503 and a dropped connection', async () => {
    const staged = join(root, 'staged');
    const bytes = Buffer.alloc(1024 * 1024, 17);
    const modified = new Date('2024-01-02T03:04:05.678Z');
    await writeFile(staged, bytes);
    failures.push(503, 'disconnect');
    await bucket.publish(source, staged, modified);
    expect(attempts).toBe(3);
    expect(objects.get(bucket.key(source))!.bytes.equals(bytes)).toBe(true);
    expect(objects.get(bucket.key(source))!.mtime).toBe(modified.toISOString());
    await expect(readFile(staged)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('retries transient reads and deletes, but fails fast for permanent responses', async () => {
    await bucket.put(source, Buffer.from('asset'));
    failures.push(502);
    expect(await bucket.exists(source)).toBe(true);
    failures.push('disconnect');
    const response = await bucket.get(source);
    expect(await response.text()).toBe('asset');
    failures.push(403);
    await expect(bucket.get(source)).rejects.toThrow('403');
    failures.push(429);
    await bucket.delete(source);
    expect(attempts).toBe(8);
    expect(objects.has(bucket.key(source))).toBe(false);
  });

  it('does not replay conditional writes, copies or one-shot streams', async () => {
    failures.push(503, 'disconnect', 503, 503);
    await expect(bucket.put(source, Buffer.of(1), new Date(), { ifNoneMatch: '*' })).rejects.toThrow('503');
    await expect(bucket.put(source, Buffer.of(2), new Date(), { ifMatch: '"old"' })).rejects.toThrow();
    await expect(bucket.copy(source, join(root, 'library', 'copy.jpg'))).rejects.toThrow('503');
    await expect(
      bucket.get(source, { method: 'PUT', body: new Blob(['one-shot']).stream(), duplex: 'half' } as RequestInit),
    ).rejects.toThrow('503');
    expect(attempts).toBe(4);
    expect(objects.size).toBe(0);
  });

  it('retains the input on a failed upload and cleans failed derivative work', async () => {
    const staged = join(root, 'staged');
    const path = join(root, 'thumbs/fail');
    await writeFile(staged, 'input');
    await expect(bucket.publish(path, staged)).rejects.toMatchObject({ code: 'EIO' });
    expect(attempts).toBe(3);
    expect(await readFile(staged, 'utf8')).toBe('input');
    await expect(bucket.write(path, (temp) => writeFile(temp, 'output'))).rejects.toMatchObject({ code: 'EIO' });
    expect(await readdir(join(root, '.immich-s3-cache'))).toEqual([]);
  });

  it('shares concurrent cache fills and protects active readers through eviction', async () => {
    await bucket.put(source, Buffer.from('large picture'));
    const [a, b] = await Promise.all([bucket.acquire(source), bucket.acquire(source)]);
    expect(a!.path).toEqual(b!.path);
    expect(reads).toBe(1);
    await a![Symbol.asyncDispose]();
    expect(await readFile(b!.path, 'utf8')).toBe('large picture');
    await b![Symbol.asyncDispose]();
    await expect(readFile(b!.path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('updates files without modifying a cached input or serving a stale version', async () => {
    await bucket.put(source, Buffer.from('first'));
    await using a = await bucket.acquire(source);
    await bucket.write(source, (temp) => appendFile(temp, '!'), true);
    await using b = await bucket.acquire(source);
    expect(await readFile(a!.path, 'utf8')).toBe('first');
    expect(await readFile(b!.path, 'utf8')).toBe('first!');
    await bucket.delete(source);
    await expect(bucket.acquire(source)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('retains the original until the database accepts a verified copy', async () => {
    const target = join(root, 'library', 'moved.jpg');
    await bucket.put(source, Buffer.from('original'));
    await expect(
      bucket.move(source, target, async () => {
        expect(await bucket.exists(source)).toBe(true);
        expect(await bucket.exists(target)).toBe(true);
        throw new Error('Database unavailable');
      }),
    ).rejects.toThrow('Database unavailable');
    expect(await bucket.exists(source)).toBe(true);
    await bucket.move(source, target, async () => {
      expect(await buffer(bucket.stream(target))).toEqual(Buffer.from('original'));
    });
    expect(await bucket.exists(source)).toBe(false);
  });

  it('serializes competing edits and refuses to overwrite a newer sidecar from another process', async () => {
    const path = source + '.xmp';
    await Promise.all([
      bucket.write(path, (temp) => appendFile(temp, 'one'), true),
      bucket.write(path, (temp) => appendFile(temp, 'two'), true),
    ]);
    expect(await buffer(bucket.stream(path))).toEqual(Buffer.from('onetwo'));
    await expect(
      bucket.write(
        path,
        async (temp) => {
          await appendFile(temp, 'stale');
          await bucket.put(path, Buffer.from('newer'));
        },
        true,
      ),
    ).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await buffer(bucket.stream(path))).toEqual(Buffer.from('newer'));
  });

  it('copies encoded objects, paginates ordered prefixes and rejects unsafe keys', async () => {
    const folder = join(root, 'library', 'user');
    const target = join(folder, '2026', 'Me & you #1 %.jpg');
    const second = join(folder, '2026', 'výlet.jpg');
    await bucket.put(source, Buffer.from('file'));
    await bucket.copy(source, target);
    await bucket.copy(target, second);
    expect(await Array.fromAsync(bucket.list(folder))).toEqual([target, second]);
    const copy = await bucket.get(second);
    expect(await copy.text()).toBe('file');
    objects.set('library/user/../../escape', objects.get(bucket.key(source))!);
    await expect(Array.fromAsync(bucket.list(folder))).rejects.toThrow('Invalid object path');
  });
});
