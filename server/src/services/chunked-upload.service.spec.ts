import { HttpStatus } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { StorageCore } from 'src/cores/storage.core.js';
import { AssetMediaStatus } from 'src/dtos/asset-media-response.dto.js';
import { AssetMediaCreateDto } from 'src/dtos/asset-media.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { ChunkedUploadFinishDto, ChunkedUploadHeaderSchema, MAX_CHUNK_LENGTH } from 'src/dtos/chunked-upload.dto.js';
import { StorageFolder } from 'src/enum.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { AssetMediaService } from 'src/services/asset-media.service.js';
import { ChunkedUploadService } from 'src/services/chunked-upload.service.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { getMocks, newTestService } from 'test/utils.js';

const id = 'a'.repeat(40);
const data = randomBytes(3000);
const assetId = '7c1d3e6a-8f2b-4c55-9a1e-2b3c4d5e6f70';

const finishDto = (originalFileName = 'VID_1.mp4'): ChunkedUploadFinishDto => ({
  originalFileName,
  size: data.length,
  fields: AssetMediaCreateDto.schema.parse({
    fileCreatedAt: '2026-01-01T00:00:00.000Z',
    fileModifiedAt: '2026-01-01T00:00:00.000Z',
    isFavorite: 'false',
    deviceAssetId: 'device-asset',
    deviceId: 'device',
  }),
});

const expectStatus = (promise: Promise<unknown>, status: HttpStatus, response?: object) =>
  expect(promise).rejects.toMatchObject(response ? { status, response } : { status });

describe(ChunkedUploadService.name, () => {
  let sut: ChunkedUploadService;
  let assetMedia: AssetMediaService;
  let auth: AuthDto;
  let mediaLocation: string;

  const partPath = () => join(mediaLocation, 'upload', auth.user.id, 'chunked', `${id}.part`);
  const partSize = () => stat(partPath()).then((stats) => stats.size);
  const put = (offset: number, body: Buffer | Readable, length = data.length) =>
    sut.putChunk(auth, id, { offset, length, body: Buffer.isBuffer(body) ? Readable.from([body]) : body });
  const uploadAll = async () => {
    await put(0, data.subarray(0, 1000));
    await put(1000, data.subarray(1000));
  };

  beforeEach(async () => {
    const mocks = getMocks();
    const logger = mocks.logger as unknown as LoggingRepository;
    const storage = new StorageRepository(logger);
    ({ sut: assetMedia } = newTestService(AssetMediaService, { storage }));
    sut = new ChunkedUploadService(logger, storage, new CryptoRepository(), assetMedia);

    mediaLocation = await mkdtemp(join(tmpdir(), 'chunked-upload-'));
    StorageCore.setMediaLocation(mediaLocation);
    auth = AuthFactory.create();
    vi.spyOn(assetMedia, 'uploadAsset').mockResolvedValue({ id: assetId, status: AssetMediaStatus.CREATED });
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await rm(mediaLocation, { recursive: true, force: true });
  });

  describe('putChunk', () => {
    it('should reject oversized and invalid ranges before opening a file', () => {
      const headers = { 'upload-offset': '0', 'upload-length': String(MAX_CHUNK_LENGTH * 2) };
      expect(() =>
        ChunkedUploadHeaderSchema.parse({ ...headers, 'content-length': String(MAX_CHUNK_LENGTH + 1) }),
      ).toThrow();
      expect(() => ChunkedUploadHeaderSchema.parse({ ...headers, 'upload-length': '0' })).toThrow();
      expect(() => ChunkedUploadHeaderSchema.parse({ ...headers, 'upload-offset': '-1' })).toThrow();
      expect(() =>
        ChunkedUploadHeaderSchema.parse({
          ...headers,
          'upload-offset': '1',
          'upload-length': '1',
          'content-length': '1',
        }),
      ).toThrow();
    });

    it('should enforce the chunk size limit for streamed transfers without Content-Length', async () => {
      const block = Buffer.alloc(1024 * 1024);
      const stream = Readable.from(Array.from({ length: 17 }, () => block));
      await expectStatus(put(0, stream, MAX_CHUNK_LENGTH + block.length), HttpStatus.BAD_REQUEST);
      await expect(partSize()).resolves.toBeLessThanOrEqual(MAX_CHUNK_LENGTH);
    });

    it('should check quota on resumed requests', async () => {
      auth = AuthFactory.create({ quotaSizeInBytes: 2000, quotaUsageInBytes: 0 });
      await put(0, data.subarray(0, 1000), 2000);
      await expectStatus(put(1000, data.subarray(1000)), HttpStatus.BAD_REQUEST);
      await expect(partSize()).resolves.toBe(1000);
    });

    it('should reject read-only links before accepting chunks or returning cached results', async () => {
      auth = AuthFactory.from().sharedLink({ allowUpload: true }).build();
      await uploadAll();
      await sut.finish(auth, id, finishDto());
      auth.sharedLink!.allowUpload = false;
      await expectStatus(put(0, data), HttpStatus.UNAUTHORIZED);
      await expectStatus(sut.finish(auth, id, finishDto()), HttpStatus.UNAUTHORIZED);
    });

    it('should keep the owner and each upload link isolated', async () => {
      const owner = auth;
      await uploadAll();
      auth = AuthFactory.from(owner.user).sharedLink({ allowUpload: true }).build();
      await expectStatus(sut.finish(auth, id, finishDto()), HttpStatus.NOT_FOUND);
      await put(0, data.subarray(0, 1000));
      const link = auth;
      auth = AuthFactory.from(owner.user).sharedLink({ allowUpload: true }).build();
      await expect(put(0, data)).resolves.toEqual({ size: data.length });
      await expect(sut.finish(auth, id, finishDto())).resolves.toMatchObject({ id: assetId });
      await expectStatus(sut.finish(link, id, finishDto()), HttpStatus.CONFLICT, { size: 1000 });
      await expect(sut.finish(owner, id, finishDto())).resolves.toMatchObject({ id: assetId });
    });

    it('should report size 0 for an empty first request', async () => {
      await expect(put(0, Buffer.alloc(0))).resolves.toEqual({ size: 0 });
    });

    it('should append chunks and report the new size', async () => {
      await expect(put(0, data.subarray(0, 1000))).resolves.toEqual({ size: 1000 });
      await expect(put(1000, data.subarray(1000))).resolves.toEqual({ size: data.length });
      await expect(readFile(partPath())).resolves.toEqual(data);
    });

    it('should reject a wrong offset with the current size and write nothing', async () => {
      await put(0, data.subarray(0, 1000));
      await expectStatus(put(0, data.subarray(0, 1000)), HttpStatus.CONFLICT, { size: 1000 });
      await expectStatus(put(2000, data.subarray(2000)), HttpStatus.CONFLICT, { size: 1000 });
      await expect(partSize()).resolves.toBe(1000);
    });

    it('should lock an id while a chunk is being written', async () => {
      const body = new PassThrough();
      const first = put(0, body);
      await expectStatus(put(0, Buffer.alloc(0)), HttpStatus.LOCKED);
      await expectStatus(sut.finish(auth, id, finishDto()), HttpStatus.LOCKED);
      body.end(data);
      await expect(first).resolves.toEqual({ size: data.length });
    });

    it('should keep the bytes of an aborted chunk as the resume offset', async () => {
      const body = new PassThrough();
      const request = put(0, body);
      body.write(data.subarray(0, 500));
      await vi.waitFor(() => expect(partSize()).resolves.toBe(500));
      body.destroy(new Error('aborted'));
      await expect(request).rejects.toThrow('aborted');

      await expectStatus(put(0, Buffer.alloc(0)), HttpStatus.CONFLICT, { size: 500 });
      await expect(put(500, data.subarray(500))).resolves.toEqual({ size: data.length });
      await expect(readFile(partPath())).resolves.toEqual(data);
    });

    it('should not write past the upload length', async () => {
      await expectStatus(put(0, data, 1000), HttpStatus.BAD_REQUEST);
      await expect(partSize()).resolves.toBeLessThanOrEqual(1000);
    });

    it('should reject a new upload that exceeds the quota', async () => {
      auth = AuthFactory.create({ quotaSizeInBytes: 2000, quotaUsageInBytes: 0 });
      await expectStatus(put(0, Buffer.alloc(0)), HttpStatus.BAD_REQUEST, {
        message: 'Quota has been exceeded!',
        error: 'Bad Request',
        statusCode: 400,
      });
    });

    it('should remove stale parts of the same user when an upload starts', async () => {
      const folder = join(mediaLocation, 'upload', auth.user.id, 'chunked');
      const stale = join(folder, `${'b'.repeat(40)}.part`);
      const fresh = join(folder, `${'c'.repeat(40)}.part`);
      await mkdir(folder, { recursive: true });
      await writeFile(stale, 'old');
      await writeFile(fresh, 'new');
      const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
      await utimes(stale, threeDaysAgo, threeDaysAgo);

      await put(0, Buffer.alloc(0));

      await vi.waitFor(async () => expect(await readdir(folder)).not.toContain(`${'b'.repeat(40)}.part`));
      expect(await readdir(folder)).toContain(`${'c'.repeat(40)}.part`);
    });
  });

  describe('finish', () => {
    it('retries bucket publication without retransmitting the original or sidecar', async () => {
      vi.stubEnv('IMMICH_MEDIA_BUCKET', 'test');
      const buffer = Buffer.from('<xmpmeta/>');
      const sidecar = { size: buffer.length, checksum: createHash('sha1').update(buffer).digest('hex') };
      await uploadAll();
      await sut.putChunk(auth, id, { offset: 0, length: sidecar.size, sidecar: true, body: Readable.from([buffer]) });
      const dto = { ...finishDto(), sidecar };
      vi.mocked(assetMedia.uploadAsset).mockImplementationOnce(async (_auth, _dto, file) => {
        await rm(file.originalPath);
        throw new Error('sidecar publication failed');
      });
      await expect(sut.finish(auth, id, dto)).rejects.toThrow('sidecar publication failed');
      await expect(readFile(partPath())).resolves.toEqual(data);
      await expect(readFile(`${partPath()}.xmp.part`)).resolves.toEqual(buffer);
      const failed = vi.mocked(assetMedia.uploadAsset).mock.calls[0];
      await expect(stat(failed[3]!.originalPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(sut.finish(auth, id, dto)).resolves.toMatchObject({ id: assetId });
      await expect(sut.finish(auth, id, dto)).resolves.toMatchObject({ id: assetId });
      expect(assetMedia.uploadAsset).toHaveBeenCalledTimes(2);
      await expect(stat(partPath())).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(stat(`${partPath()}.xmp.part`)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('should validate the XMP sidecar and pass both staged files through the normal upload path', async () => {
      const buffer = Buffer.from('<xmpmeta/>');
      const sidecar = { size: buffer.length, checksum: createHash('sha1').update(buffer).digest('hex') };
      const send = (offset: number, body: Buffer) =>
        sut.putChunk(auth, id, { offset, length: sidecar.size, sidecar: true, body: Readable.from([body]) });
      await uploadAll();
      await send(0, buffer.subarray(0, 4));
      const dto = { ...finishDto(), sidecar };
      await expectStatus(sut.finish(auth, id, dto), HttpStatus.CONFLICT, { size: 4, sidecar: true });
      await send(4, buffer.subarray(4));
      await expectStatus(
        sut.finish(auth, id, { ...dto, sidecar: { ...sidecar, checksum: id } }),
        HttpStatus.BAD_REQUEST,
      );
      expect(assetMedia.uploadAsset).not.toHaveBeenCalled();
      await send(0, buffer);
      await expect(sut.finish(auth, id, dto)).resolves.toMatchObject({ id: assetId });
      const { 2: file, 3: xmp } = vi.mocked(assetMedia.uploadAsset).mock.calls[0];
      await expect(readFile(file.originalPath)).resolves.toEqual(data);
      expect(xmp?.originalPath).toMatch(/\.xmp$/);
      await expect(readFile(xmp!.originalPath)).resolves.toEqual(buffer);
    });

    it('should discard corrupt parts and allow a fresh upload with the same id', async () => {
      await uploadAll();
      await expectStatus(sut.finish(auth, id, { ...finishDto(), checksum: '0'.repeat(40) }), HttpStatus.BAD_REQUEST);
      await expect(stat(partPath())).rejects.toMatchObject({ code: 'ENOENT' });
      expect(assetMedia.uploadAsset).not.toHaveBeenCalled();
      await uploadAll();
      const checksum = createHash('sha1').update(data).digest('hex');
      await expect(sut.finish(auth, id, { ...finishDto(), checksum })).resolves.toMatchObject({ id: assetId });
    });

    it('should invalidate a cached error when a new upload begins', async () => {
      vi.mocked(assetMedia.uploadAsset).mockRejectedValueOnce(new Error('database is down'));
      await uploadAll();
      await expect(sut.finish(auth, id, finishDto())).rejects.toThrow('database is down');
      await uploadAll();
      await expect(sut.finish(auth, id, finishDto())).resolves.toMatchObject({ id: assetId });
      expect(assetMedia.uploadAsset).toHaveBeenCalledTimes(2);
    });

    it('should move the part to the upload folder and create the asset', async () => {
      await uploadAll();

      await expect(sut.finish(auth, id, finishDto())).resolves.toEqual({
        id: assetId,
        status: AssetMediaStatus.CREATED,
      });

      const [, dto, file] = vi.mocked(assetMedia.uploadAsset).mock.calls[0];
      expect(dto).toEqual(finishDto().fields);
      expect(file).toEqual({
        uuid: expect.any(String),
        checksum: createHash('sha1').update(data).digest(),
        originalPath: StorageCore.getNestedPath(StorageFolder.Upload, auth.user.id, `${file.uuid}.mp4`),
        originalName: 'VID_1.mp4',
        size: data.length,
      });
      await expect(readFile(file.originalPath)).resolves.toEqual(data);
      await expect(stat(partPath())).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('should return 404 without a part', async () => {
      await expectStatus(sut.finish(auth, id, finishDto()), HttpStatus.NOT_FOUND);
    });

    it('should return the current size when the part is incomplete', async () => {
      await put(0, data.subarray(0, 1000));
      await expectStatus(sut.finish(auth, id, finishDto()), HttpStatus.CONFLICT, { size: 1000 });
      await put(1000, data.subarray(1000));
      await expect(sut.finish(auth, id, finishDto())).resolves.toMatchObject({ id: assetId });
    });

    it('should return the cached result when repeated', async () => {
      await uploadAll();
      const first = await sut.finish(auth, id, finishDto());
      await expect(sut.finish(auth, id, finishDto())).resolves.toEqual(first);
      expect(assetMedia.uploadAsset).toHaveBeenCalledTimes(1);
    });

    it('should cache the error once the part was consumed', async () => {
      vi.mocked(assetMedia.uploadAsset).mockRejectedValue(new Error('database is down'));
      await uploadAll();
      await expect(sut.finish(auth, id, finishDto())).rejects.toThrow('database is down');
      await expect(sut.finish(auth, id, finishDto())).rejects.toThrow('database is down');
      expect(assetMedia.uploadAsset).toHaveBeenCalledTimes(1);
    });

    it('should not cache an error that left the part in place', async () => {
      await uploadAll();
      await expectStatus(sut.finish(auth, id, finishDto('notes.txt')), HttpStatus.BAD_REQUEST);
      await expect(sut.finish(auth, id, finishDto())).resolves.toMatchObject({ id: assetId });
    });

    it('should answer 202 after 20 seconds and finish the work only once', async () => {
      let resolveUpload!: () => void;
      vi.mocked(assetMedia.uploadAsset).mockReturnValue(
        new Promise((resolve) => {
          resolveUpload = () => resolve({ id: assetId, status: AssetMediaStatus.DUPLICATE });
        }),
      );
      await uploadAll();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      const first = sut.finish(auth, id, finishDto());
      await vi.waitFor(() => expect(assetMedia.uploadAsset).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(first).resolves.toEqual({ status: 'processing' });

      const second = sut.finish(auth, id, finishDto());
      resolveUpload();
      await expect(second).resolves.toEqual({ id: assetId, status: AssetMediaStatus.DUPLICATE });
      expect(assetMedia.uploadAsset).toHaveBeenCalledTimes(1);
    });
  });
});
