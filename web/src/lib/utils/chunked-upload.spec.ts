import { ApiError, cancelUploadRequests, uploadRequest } from '#lib/utils.ts';
import { chunkedUpload } from '#lib/utils/chunked-upload.ts';
import { test } from '#test/unit/fixtures.ts';
import { AssetMediaStatus, getBaseUrl } from '@immich/sdk';
import { afterEach, beforeEach, describe, expect, vi } from 'vitest';

vi.mock('#lib/utils.ts', { spy: true });

describe('chunked uploads', () => {
  const size = 8 * 1024 ** 2 + 17;
  const file = new File([new Uint8Array(size)], 'photo.jpg');
  const checksum = 'a'.repeat(40);
  const fields = { fileCreatedAt: new Date().toISOString(), isFavorite: 'false', visibility: 'locked' };
  const query = '?key=uploadKey';
  const progress = vi.fn();
  const upload = () => chunkedUpload({ file, checksum, fields, query, progress });
  const result = { id: 'asset-id', status: AssetMediaStatus.Created };
  const send = vi.mocked(uploadRequest);

  beforeEach(() => {
    vi.clearAllMocks();
    send.mockReset();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('sends bounded chunks, preserves query parameters and metadata, and polls for completion', async () => {
    send
      .mockResolvedValueOnce({ status: 200, data: { size: 0 } })
      .mockResolvedValueOnce({ status: 200, data: { size: size - 17 } })
      .mockResolvedValueOnce({ status: 200, data: { size } })
      .mockResolvedValueOnce({ status: 202, data: { status: 'processing' } })
      .mockResolvedValueOnce({ status: 201, data: result });

    const pending = upload();
    await vi.advanceTimersByTimeAsync(2999);
    expect(send).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual(result);

    const url = `${getBaseUrl()}/chunked-upload/${checksum}`;
    const calls = send.mock.calls.map(([request]) => request);
    expect(calls.slice(0, 3).map(({ data }) => (data as Blob).size)).toEqual([0, size - 17, 17]);
    expect(calls[2]).toMatchObject({
      url: url + query,
      method: 'PUT',
      headers: {
        'Upload-Length': String(size),
        'Upload-Offset': String(size - 17),
        'Content-Type': 'application/octet-stream',
      },
    });
    expect(calls[3].url).toBe(`${url}/finish${query}`);
    expect(JSON.parse(calls[3].data as string)).toEqual({ originalFileName: file.name, size, fields, checksum });
    expect(calls[4]).toEqual(calls[3]);
    expect(progress).toHaveBeenLastCalledWith(size, size);
  });

  test('resumes after interrupted transfers and reconciles a lost response without resending the full file', async () => {
    send
      .mockResolvedValueOnce({ status: 409, data: { size: size - 11 } })
      .mockRejectedValueOnce(new ProgressEvent('error'))
      .mockResolvedValueOnce({ status: 409, data: { size: size - 3 } })
      .mockRejectedValueOnce(new ApiError('Locked', 423, ''))
      .mockResolvedValueOnce({ status: 200, data: { size } })
      .mockResolvedValueOnce({ status: 200, data: { ...result, status: AssetMediaStatus.Duplicate } });

    const pending = upload();
    await vi.advanceTimersByTimeAsync(499);
    expect(send).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(send).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ ...result, status: AssetMediaStatus.Duplicate });
    expect(send.mock.calls.slice(1, 5).map(([{ data }]) => (data as Blob).size)).toEqual([11, 11, 3, 3]);
  });

  test('resumes a finish conflict from the server offset', async () => {
    send
      .mockResolvedValueOnce({ status: 409, data: { size } })
      .mockResolvedValueOnce({ status: 409, data: { size: size - 5 } })
      .mockResolvedValueOnce({ status: 200, data: { size } })
      .mockResolvedValueOnce({ status: 201, data: result });
    await expect(upload()).resolves.toEqual(result);
    expect((send.mock.calls[2][0].data as Blob).size).toBe(5);
  });

  test('limits retries and rejects permanent errors immediately', async () => {
    send.mockRejectedValue(new ApiError('Server error', 502, ''));
    const failure = expect(upload()).rejects.toMatchObject({ statusCode: 502 });
    await vi.advanceTimersByTimeAsync(15_500);
    await failure;
    expect(send).toHaveBeenCalledTimes(6);
    send.mockRejectedValue(new ApiError('Forbidden', 403, ''));
    await expect(upload()).rejects.toMatchObject({ statusCode: 403 });
    expect(send).toHaveBeenCalledTimes(7);
  });

  test('cancels the upload during retry backoff', async () => {
    send.mockRejectedValue(new ProgressEvent('error'));
    const cancellation = expect(upload()).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(250);
    cancelUploadRequests();
    await vi.advanceTimersByTimeAsync(250);
    await cancellation;
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('rejects invalid offsets and never loops indefinitely on a stalled transfer', async () => {
    for (const invalid of [-1, 0.1, size + 1, '42', null]) {
      send.mockResolvedValueOnce({ status: 409, data: { size: invalid } });
      await expect(upload()).rejects.toThrow('Invalid upload offset');
    }
    send.mockResolvedValue({ status: 200, data: { size: 0 } });
    await expect(upload()).rejects.toThrow('Upload stopped making progress');
  });
});
