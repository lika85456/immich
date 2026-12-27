import { AbortError, ApiError, trackUpload, uploadRequest } from '#lib/utils.ts';
import { getBaseUrl, type AssetMediaResponseDto } from '@immich/sdk';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const chunkedUploadThreshold = 90 * 1024 ** 2;
const chunkSize = 8 * 1024 ** 2;

type ChunkedUpload = {
  file: File;
  checksum: string;
  fields: Record<string, string>;
  query: string;
  progress: (loaded: number, total: number) => void;
};

type UploadResult = AssetMediaResponseDto | { size: number } | { status: 'processing' };

export async function chunkedUpload({ file, checksum, fields, query, progress }: ChunkedUpload) {
  const url = `${getBaseUrl()}/chunked-upload/${checksum}`;
  const controller = new AbortController();
  const unsubscribe = trackUpload(() => controller.abort(new AbortError()));

  const request = async (options: Parameters<typeof uploadRequest>[0]) => {
    for (let attempt = 0; ; attempt++) {
      controller.signal.throwIfAborted();
      try {
        return await uploadRequest<UploadResult>({ ...options, acceptStatuses: [409] });
      } catch (error) {
        const transient =
          error instanceof ProgressEvent ||
          (error instanceof ApiError && ([408, 423, 429].includes(error.statusCode) || error.statusCode >= 500));
        if (!transient || attempt >= 5) {
          throw error;
        }
        await sleep(500 * 2 ** attempt);
      }
    }
  };

  let offset = 0;
  let probe = true;
  let stalls = 0;
  try {
    while (true) {
      const finishing = offset === file.size;
      const { data, status } = finishing
        ? await request({
            url: `${url}/finish${query}`,
            headers: { 'Content-Type': 'application/json' },
            data: JSON.stringify({ originalFileName: file.name, size: file.size, fields, checksum }),
            timeout: 60_000,
          })
        : await request({
            method: 'PUT',
            url: url + query,
            headers: {
              'Content-Type': 'application/octet-stream',
              'Upload-Length': String(file.size),
              'Upload-Offset': String(offset),
            },
            data: file.slice(offset, probe ? 0 : offset + chunkSize),
            onUploadProgress: (event) => progress(offset + event.loaded, file.size),
            timeout: 600_000,
          });

      if (finishing && status === 202) {
        await sleep(3000);
        continue;
      }
      if (finishing && (status === 200 || status === 201) && data && 'id' in data) {
        return data;
      }
      const nextOffset = data && 'size' in data ? data.size : NaN;
      if (!Number.isSafeInteger(nextOffset) || nextOffset < 0 || nextOffset > file.size) {
        throw new Error('Invalid upload offset');
      }
      if (!probe && nextOffset <= offset && ++stalls > 5) {
        throw new Error('Upload stopped making progress');
      }
      probe = false;
      offset = nextOffset;
      progress(offset, file.size);
    }
  } finally {
    unsubscribe();
  }
}
