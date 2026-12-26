import AsyncLock from 'async-lock';
import { randomUUID } from 'node:crypto';
import { createWriteStream, openAsBlob, type Stats } from 'node:fs';
import { copyFile, mkdir, rm, utimes } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';

type WriteCondition = { ifMatch: string } | { ifNoneMatch: '*' };

type CacheEntry = { path: string; size: number; ready: Promise<void>; readers: number };

const decodeXml = (text: string) =>
  text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');

const encodeKey = (key: string) =>
  key
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');

const timestamp = (headers: Headers) =>
  new Date(headers.get('x-amz-meta-mtime') ?? headers.get('last-modified') ?? Date.now());

const transientStatuses = new Set([408, 429, 500, 502, 503, 504]);
const transientCodes = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

const canReplay = ({ method = 'GET', body, headers }: RequestInit) => {
  const noBody = body === undefined || body === null;
  if (method === 'GET' || method === 'HEAD') {
    return noBody;
  }
  const fields = new Headers(headers);
  if (fields.keys().some((field) => field.startsWith('if-') || field.startsWith('x-amz-copy-source'))) {
    return false;
  }
  return (method === 'DELETE' && noBody) || (method === 'PUT' && (body instanceof Blob || body instanceof Uint8Array));
};

const isTransportFailure = (error: unknown) => {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const { cause, code } = error as NodeJS.ErrnoException & { cause?: NodeJS.ErrnoException };
  return transientCodes.has(cause?.code ?? code ?? '');
};

export class MediaBucket {
  private bucket?: Promise<string>;
  private cache = new Map<string, CacheEntry>();
  private writes = new AsyncLock();
  private bytes = 0;
  private scratch: string;

  constructor(
    private base: string,
    private root: string,
    private cacheLimit = 6 * 1024 ** 3,
  ) {
    if (!isAbsolute(root) || resolve(root) === '/') {
      throw new Error('IMMICH_MEDIA_BUCKET requires a dedicated absolute IMMICH_MEDIA_LOCATION');
    }
    this.base = base.replace(/\/+$/, '');
    this.scratch = join(root, '.immich-s3-cache');
  }

  async initialize() {
    await mkdir(this.scratch, { recursive: true });
  }

  manages(path: string) {
    const key = relative(this.root, path);
    const [folder, , subfolder] = key.split('/', 3);
    if (folder === 'upload' && subfolder === 'chunked') {
      return false;
    }
    if (folder === 'encoded-video' && key.split('/').length > 5) {
      return false;
    }
    if (folder === 'backups' && (key.endsWith('.tmp') || key.startsWith('backups/yucca/'))) {
      return false;
    }
    return ['upload', 'library', 'thumbs', 'profile', 'encoded-video', 'backups'].includes(folder);
  }

  key(path: string) {
    if (!this.manages(path)) {
      throw new Error('Path outside the managed media folders');
    }
    return relative(this.root, path);
  }

  private async request(url: string, init: RequestInit = {}, accept: number[] = []) {
    const retries = canReplay(init) ? 2 : 0;
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await fetch(url, { redirect: 'error', ...init });
      } catch (error) {
        if (attempt >= retries || init.signal?.aborted || !isTransportFailure(error)) {
          throw error;
        }
        await this.backoff(attempt, init.signal);
        continue;
      }

      if (response.ok || accept.includes(response.status)) {
        return response;
      }
      await response.body?.cancel().catch(() => null);
      if (attempt >= retries || !transientStatuses.has(response.status)) {
        const code = response.status === 404 ? 'ENOENT' : response.status === 412 ? 'EEXIST' : 'EIO';
        throw Object.assign(new Error(`Media bucket ${init.method ?? 'GET'} returned ${response.status}`), { code });
      }
      await this.backoff(attempt, init.signal, response.headers.get('retry-after'));
    }
  }

  private backoff(attempt: number, signal?: AbortSignal | null, retryAfter?: string | null) {
    const jitter = 250 * 2 ** attempt * (1 + Math.random());
    const wait =
      retryAfter && !/^\d+$/.test(retryAfter) ? Date.parse(retryAfter) - Date.now() : Number(retryAfter) * 1000;
    return sleep(Math.max(jitter, Math.min(3000, wait || 0)), undefined, { signal: signal ?? undefined });
  }

  private async name() {
    this.bucket ??= this.request(`${this.base}/.ds/info`)
      .then(async (response) => {
        const { bucket } = (await response.json()) as { bucket: string };
        if (!bucket || typeof bucket !== 'string') {
          throw new Error('Invalid media bucket binding');
        }
        return encodeURIComponent(bucket);
      })
      .catch((error) => {
        this.bucket = undefined;
        throw error;
      });
    return this.bucket;
  }

  private async url(path: string) {
    return `${this.base}/${await this.name()}/${encodeKey(this.key(path))}`;
  }

  async get(path: string, init?: RequestInit, accept?: number[]) {
    return this.request(await this.url(path), init, accept);
  }

  async stat(
    path: string,
  ): Promise<
    Pick<Stats, 'size' | 'mtime' | 'mtimeMs' | 'birthtimeMs' | 'atime' | 'isDirectory' | 'isFile' | 'isCharacterDevice'>
  > {
    const { headers } = await this.get(path, { method: 'HEAD' });
    const mtime = timestamp(headers);
    return {
      size: Number(headers.get('content-length')),
      mtime,
      mtimeMs: mtime.getTime(),
      birthtimeMs: 0,
      atime: mtime,
      isDirectory: () => false,
      isFile: () => true,
      isCharacterDevice: () => false,
    };
  }

  async exists(path: string) {
    const response = await this.get(path, { method: 'HEAD' }, [404]);
    return response.ok;
  }

  async put(path: string, body: Blob | Buffer, mtime = new Date(), condition?: WriteCondition) {
    const headers = new Headers({ 'x-amz-meta-mtime': mtime.toISOString() });
    if (condition) {
      if ('ifMatch' in condition) {
        headers.set('if-match', condition.ifMatch);
      } else {
        headers.set('if-none-match', condition.ifNoneMatch);
      }
    }
    const response = await this.request(await this.url(path), {
      method: 'PUT',
      body: body instanceof Blob ? body : new Uint8Array(body),
      headers,
    });
    await response.body?.cancel();
  }

  async publish(path: string, source: string, mtime?: Date) {
    await this.put(path, await openAsBlob(source), mtime);
    await rm(source, { force: true });
  }

  async copy(source: string, target: string) {
    const response = await this.request(await this.url(target), {
      method: 'PUT',
      headers: { 'x-amz-copy-source': `/${await this.name()}/${encodeKey(this.key(source))}` },
    });
    const result = await response.text();
    if (!result.includes('<CopyObjectResult')) {
      throw new Error('Media bucket copy failed');
    }
  }

  async move(source: string, target: string, commit?: () => Promise<unknown>) {
    if (source === target) {
      return;
    }
    await this.writes.acquire([source, target].sort(), async () => {
      await this.copy(source, target);
      const [before, after] = await Promise.all([
        this.get(source, { method: 'HEAD' }),
        this.get(target, { method: 'HEAD' }),
      ]);
      const etag = before.headers.get('etag');
      if (
        !etag ||
        etag !== after.headers.get('etag') ||
        before.headers.get('content-length') !== after.headers.get('content-length')
      ) {
        throw new Error('Media bucket copy verification failed');
      }
      await commit?.();
      await this.deleteObject(source);
    });
  }

  async delete(path: string) {
    await this.writes.acquire(path, () => this.deleteObject(path));
  }

  private async deleteObject(path: string) {
    const response = await this.get(path, { method: 'DELETE' }, [404]);
    await response.body?.cancel();
  }

  async *list(folder: string) {
    const prefix = this.key(folder) + '/';
    const query = new URLSearchParams({ 'list-type': '2', prefix });
    for (;;) {
      const response = await this.request(`${this.base}/?${query}`);
      const xml = await response.text();
      if (!xml.includes('<ListBucketResult')) {
        throw new Error('Invalid media bucket listing');
      }
      for (const match of xml.matchAll(/<Key>(.*?)<\/Key>/gs)) {
        const key = decodeXml(match[1]);
        if (!key.startsWith(prefix) || key.split('/').some((part) => !part || part === '.' || part === '..')) {
          throw new Error('Invalid object path in media bucket');
        }
        yield join(this.root, key);
      }
      if (!xml.includes('<IsTruncated>true</IsTruncated>')) {
        break;
      }
      const token = xml.match(/<NextContinuationToken>(.*?)<\/NextContinuationToken>/s)?.[1];
      if (!token || query.get('continuation-token') === decodeXml(token)) {
        throw new Error('Invalid media bucket continuation token');
      }
      query.set('continuation-token', decodeXml(token));
    }
  }

  stream(path: string) {
    return Readable.from(this.chunks(path), { objectMode: false });
  }

  private async *chunks(path: string) {
    const response = await this.get(path);
    yield* response.body!;
  }

  private temporary(path: string) {
    return join(this.scratch, randomUUID() + extname(path));
  }

  private async download(path: string, target: string, etag: string) {
    try {
      const response = await this.get(path, { headers: { 'if-match': etag } });
      await pipeline(response.body!, createWriteStream(target, { flags: 'wx' }));
      await utimes(target, new Date(), timestamp(response.headers));
    } catch (error) {
      await rm(target, { force: true });
      throw error;
    }
  }

  private async trim() {
    for (const [key, entry] of this.cache) {
      if (this.bytes <= this.cacheLimit && this.cache.size <= 4096) {
        break;
      }
      if (entry.readers > 0) {
        continue;
      }
      this.cache.delete(key);
      this.bytes -= entry.size;
      await rm(entry.path, { force: true });
    }
  }

  async acquire(path: string) {
    if (!this.manages(path)) {
      return;
    }
    const { headers } = await this.get(path, { method: 'HEAD' });
    const etag = headers.get('etag');
    if (!etag) {
      throw new Error('Missing media bucket ETag');
    }
    const key = JSON.stringify([path, etag]);
    let entry = this.cache.get(key);
    if (entry) {
      this.cache.delete(key);
    } else {
      const target = this.temporary(path);
      const size = Number(headers.get('content-length'));
      entry = { path: target, size, ready: this.download(path, target, etag), readers: 0 };
      this.bytes += size;
    }
    this.cache.set(key, entry);
    entry.readers++;
    try {
      await entry.ready;
    } catch (error) {
      if (this.cache.get(key) === entry) {
        this.cache.delete(key);
        this.bytes -= entry.size;
      }
      throw error;
    }
    return {
      path: entry.path,
      etag,
      [Symbol.asyncDispose]: async () => {
        entry.readers--;
        await this.trim();
      },
    };
  }

  async write(path: string, produce: (target: string) => Promise<unknown>, update = false) {
    await this.writes.acquire(path, async () => {
      const target = this.temporary(path);
      try {
        let condition: WriteCondition | undefined;
        if (update) {
          if (await this.exists(path)) {
            await using original = await this.acquire(path);
            await copyFile(original!.path, target);
            condition = { ifMatch: original!.etag };
          } else {
            condition = { ifNoneMatch: '*' };
          }
        }
        await produce(target);
        await this.put(path, await openAsBlob(target), new Date(), condition);
      } finally {
        await rm(target, { force: true });
      }
    });
  }
}

export const mediaBucket = process.env.IMMICH_MEDIA_BUCKET
  ? new MediaBucket(process.env.IMMICH_MEDIA_BUCKET, process.env.IMMICH_MEDIA_LOCATION ?? '')
  : undefined;

export const writeMedia = async (path: string, produce: (target: string) => Promise<unknown>, update = false) => {
  if (mediaBucket?.manages(path)) {
    await mediaBucket.write(path, produce, update);
  } else {
    await produce(path);
  }
};
