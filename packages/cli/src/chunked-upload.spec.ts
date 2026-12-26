import { AssetVisibility, defaults } from '@immich/sdk';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { sendChunkedUpload } from 'src/chunked-upload.js';
import { uploadFiles } from 'src/commands/asset.js';
import { sha1 } from 'src/utils.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

describe('chunked uploads', () => {
  const mib = 1024 ** 2;
  const fileSize = 101 * mib;
  const id = randomUUID();
  const apiKey = randomUUID();
  const previous = { baseUrl: defaults.baseUrl, headers: defaults.headers };
  let directory: string;
  let input: string;
  let handle: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
  const server = createServer((request, response) => {
    void handle(request, response).catch((error) => response.writeHead(400).end(String(error)));
  });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'immich-cli-'));
    input = join(directory, 'trip.mp4');
    await writeFile(input, '');
    await truncate(input, fileSize);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Missing test server address');
    }
    defaults.baseUrl = `http://127.0.0.1:${address.port}/api`;
    defaults.headers = { 'x-api-key': apiKey };
  });

  afterEach(async () => {
    Object.assign(defaults, previous);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });

  it('resumes a large asset, sends XMP and handles a lost acknowledgement', async () => {
    const xmp = Buffer.from('<xmpmeta/>');
    await writeFile(`${input}.xmp`, xmp);
    const checksum = await sha1(input);
    const offsets: number[] = [];
    const lengths: number[] = [];
    const xmpParts: Buffer[] = [];
    let metadata: unknown;
    let staged = 92 * mib;
    let hasLostResponse = false;

    handle = async (request, response) => {
      const body = await buffer(request);
      if (request.headers['x-api-key'] !== apiKey || !request.url?.startsWith('/api/chunked-upload/')) {
        response.writeHead(403).end();
        return;
      }
      if (request.url.endsWith('/finish')) {
        metadata = JSON.parse(body.toString());
        response.writeHead(201).end(JSON.stringify({ id, status: 'created' }));
        return;
      }
      if (request.url.endsWith('/sidecar')) {
        xmpParts.push(body);
        response.end(JSON.stringify({ size: body.length }));
        return;
      }
      const offset = Number(request.headers['upload-offset']);
      offsets.push(offset);
      lengths.push(body.length);
      if (offset !== staged) {
        response.writeHead(409).end(JSON.stringify({ size: staged }));
        return;
      }
      staged += body.length;
      if (!hasLostResponse) {
        hasLostResponse = true;
        response.destroy();
        return;
      }
      response.end(JSON.stringify({ size: staged }));
    };

    const uploaded = await uploadFiles(
      [input],
      { concurrency: 1, visibility: AssetVisibility.Hidden },
      new Map([[input, checksum]]),
    );
    expect(uploaded).toEqual([{ id, filepath: input }]);
    expect(offsets).toEqual([0, 92 * mib, 92 * mib, 100 * mib]);
    expect(lengths).toEqual([0, 8 * mib, 8 * mib, mib]);
    expect(staged).toBe(fileSize);
    expect(Buffer.concat(xmpParts)).toEqual(xmp);
    expect(metadata).toMatchObject({
      checksum,
      originalFileName: 'trip.mp4',
      size: fileSize,
      fields: { visibility: 'hidden' },
      sidecar: { size: xmp.length, checksum: createHash('sha1').update(xmp).digest('hex') },
    });
  });

  it('only falls back on a missing probe endpoint and rejects out-of-range offsets', async () => {
    const stats = await stat(input);
    handle = async (request, response) => {
      await buffer(request);
      response.writeHead(404).end();
    };
    await expect(sendChunkedUpload({ input, stats })).resolves.toBeUndefined();
    handle = async (request, response) => {
      await buffer(request);
      response.writeHead(409).end(JSON.stringify({ size: fileSize + 1 }));
    };
    await expect(sendChunkedUpload({ input, stats })).rejects.toThrow('Invalid upload offset');
  });
});
