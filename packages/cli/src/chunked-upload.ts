import { AssetMediaResponseDto, AssetMediaStatus, AssetVisibility, defaults } from '@immich/sdk';
import { createHash } from 'node:crypto';
import { openAsBlob, Stats } from 'node:fs';
import { basename, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { sha1 } from 'src/utils.js';

const chunkSize = 8 * 1024 ** 2;

type Input = {
  input: string;
  stats: Stats;
  checksum?: string;
  sidecarPath?: string;
  visibility?: AssetVisibility;
};

const request = async (url: string, method: 'PUT' | 'POST', headers: Record<string, string>, body: Blob | string) => {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, {
        method,
        headers: { ...(defaults.headers as Record<string, string>), ...headers },
        redirect: 'error',
        signal: AbortSignal.timeout(method === 'PUT' ? 600_000 : 60_000),
        body,
      });
      if (attempt === 3 || (![408, 423, 429].includes(response.status) && response.status < 500)) {
        return response;
      }
      await response.body?.cancel();
    } catch (error) {
      if (attempt === 3) {
        throw error;
      }
    }
    await sleep(500 * 2 ** attempt);
  }
};

const hasSentParts = async (url: string, file: Blob) => {
  let offset = 0;
  let isProbe = true;
  let stalls = 0;
  while (offset < file.size) {
    const response = await request(
      url,
      'PUT',
      {
        'Content-Type': 'application/octet-stream',
        'Upload-Length': String(file.size),
        'Upload-Offset': String(offset),
      },
      file.slice(offset, isProbe ? 0 : offset + chunkSize),
    );
    if (response.status === 404 && isProbe) {
      await response.body?.cancel();
      return false;
    }
    if (response.status !== 200 && response.status !== 409) {
      throw new Error(await response.text());
    }
    const { size: next } = (await response.json()) as { size: number };
    if (!Number.isSafeInteger(next) || next < 0 || next > file.size) {
      throw new Error('Invalid upload offset');
    }
    if (!isProbe && next <= offset && ++stalls > 3) {
      throw new Error('Upload stopped making progress');
    }
    isProbe = false;
    offset = next;
  }
  return true;
};

export const sendChunkedUpload = async ({ input, stats, checksum, sidecarPath, visibility }: Input) => {
  const file = await openAsBlob(input);
  if (file.size !== stats.size) {
    throw new Error('File size changed during upload');
  }
  const xmp = sidecarPath ? await openAsBlob(sidecarPath) : undefined;
  const sidecar = sidecarPath && xmp?.size ? { size: xmp.size, checksum: await sha1(sidecarPath) } : undefined;
  const id = createHash('sha1')
    .update(JSON.stringify([resolve(input), file.size, stats.mtimeMs, stats.ctimeMs, checksum, sidecar?.checksum]))
    .digest('hex');
  const url = `${defaults.baseUrl}/chunked-upload/${id}`;
  if (sidecar && xmp && !(await hasSentParts(`${url}/sidecar`, xmp))) {
    return;
  }
  if (!(await hasSentParts(url, file))) {
    return;
  }

  const modified = stats.mtime.toISOString();
  const body = JSON.stringify({
    originalFileName: basename(input),
    size: file.size,
    checksum,
    sidecar,
    fields: { fileCreatedAt: modified, fileModifiedAt: modified, isFavorite: 'false', visibility },
  });
  for (;;) {
    const response = await request(`${url}/finish`, 'POST', { 'Content-Type': 'application/json' }, body);
    if (response.status === 202) {
      await response.body?.cancel();
      await sleep(3000);
      continue;
    }
    if (response.status !== 200 && response.status !== 201) {
      throw new Error(await response.text());
    }
    const result = (await response.json()) as AssetMediaResponseDto;
    if (!result.id || ![AssetMediaStatus.Created, AssetMediaStatus.Duplicate].includes(result.status)) {
      throw new Error('Invalid upload result');
    }
    return result;
  }
};
