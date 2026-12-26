import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { link, readdir, rename, rm, stat, statfs, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StorageCore } from 'src/cores/storage.core.js';
import { AssetMediaResponseDto } from 'src/dtos/asset-media-response.dto.js';
import { UploadFieldName } from 'src/dtos/asset-media.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { ChunkedUploadFinishDto, ChunkedUploadSizeDto, MAX_CHUNK_LENGTH } from 'src/dtos/chunked-upload.dto.js';
import { StorageFolder } from 'src/enum.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { AssetMediaService } from 'src/services/asset-media.service.js';
import type { UploadFile, UploadRequest } from 'src/types.js';
import { requireUploadAccess } from 'src/utils/access.js';

const STALE_PART_MS = 48 * 60 * 60 * 1000;
const FINISH_WAIT_MS = 20 * 1000;
const FINISH_RESULT_TTL_MS = 60 * 60 * 1000;

export type Chunk = { offset: number; length: number; body: Readable; sidecar?: boolean };

export type ChunkedUploadFinishResponse = AssetMediaResponseDto | { status: 'processing' };

const limitBytes = (max: number) =>
  async function* (source: AsyncIterable<Buffer>) {
    let total = 0;
    for await (const chunk of source) {
      total += chunk.length;
      if (total > max) {
        throw new BadRequestException('Chunk exceeds the request or upload size limit');
      }
      yield chunk;
    }
  };

// The size of each .part file is the only upload state.
// Both maps are keyed by that path, so ids never collide across users.
@Injectable()
export class ChunkedUploadService {
  private locks = new Set<string>();
  private finishes = new Map<string, Promise<AssetMediaResponseDto>>();

  constructor(
    private logger: LoggingRepository,
    private storageRepository: StorageRepository,
    private cryptoRepository: CryptoRepository,
    private assetMediaService: AssetMediaService,
  ) {
    this.logger.setContext(ChunkedUploadService.name);
  }

  async putChunk(auth: AuthDto, id: string, { offset, length, body, sidecar }: Chunk): Promise<ChunkedUploadSizeDto> {
    requireUploadAccess(auth);
    this.requireQuota(auth, length);
    const assetPath = this.getPartPath(auth, id);
    const path = sidecar ? this.sidecarPath(assetPath) : assetPath;
    return this.withLock(assetPath, async () => {
      if (offset === 0) {
        this.removeStaleParts(path).catch((error) => this.logger.warn(`Failed to remove stale parts: ${error}`));
      }

      const size = (await this.getPartSize(path)) ?? 0;
      if (offset !== size) {
        throw new ConflictException({ size });
      }

      this.storageRepository.mkdirSync(dirname(path));
      const { bavail, bsize } = await statfs(dirname(path));
      if (bavail * bsize < length - offset + 1024 ** 3) {
        throw new HttpException('Insufficient upload space', HttpStatus.INSUFFICIENT_STORAGE);
      }

      this.finishes.delete(assetPath);
      const part = createWriteStream(path, { flags: 'a' });
      try {
        await pipeline(body, limitBytes(Math.min(MAX_CHUNK_LENGTH, length - offset)), part);
      } finally {
        // the next request reads the part size, so pending writes must land before the lock is released
        if (!part.closed) {
          await once(part, 'close');
        }
      }

      return { size: (await this.getPartSize(path)) ?? 0 };
    });
  }

  async finish(auth: AuthDto, id: string, dto: ChunkedUploadFinishDto): Promise<ChunkedUploadFinishResponse> {
    requireUploadAccess(auth);
    const path = this.getPartPath(auth, id);
    let finish = this.finishes.get(path);
    if (!finish) {
      finish = this.startFinish(auth, path, dto);
      this.finishes.set(path, finish);
    }

    let timer: NodeJS.Timeout | undefined;
    const processing = new Promise<ChunkedUploadFinishResponse>((resolve) => {
      timer = setTimeout(() => resolve({ status: 'processing' }), FINISH_WAIT_MS);
    });

    try {
      return await Promise.race([finish, processing]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async startFinish(auth: AuthDto, path: string, dto: ChunkedUploadFinishDto) {
    let consumed = false;
    try {
      return await this.withLock(path, async () => {
        const file = await this.prepareFile(auth, path, dto, false);
        const sidecar = dto.sidecar ? await this.prepareFile(auth, this.sidecarPath(path), dto, true) : undefined;
        if (process.env.IMMICH_MEDIA_BUCKET) {
          const staged = new Map([[path, file.originalPath]]);
          if (sidecar) {
            staged.set(this.sidecarPath(path), sidecar.originalPath);
          }
          const linked: string[] = [];
          try {
            for (const [part, upload] of staged) {
              await link(part, upload);
              linked.push(upload);
            }
            const result = await this.assetMediaService.uploadAsset(auth, dto.fields, file, sidecar);
            consumed = true;
            return result;
          } finally {
            for (const temporary of consumed ? staged.keys() : linked) {
              await rm(temporary, { force: true }).catch((error) =>
                this.logger.warn(`Failed to remove staging link: ${error}`),
              );
            }
          }
        }
        if (sidecar) {
          await rename(this.sidecarPath(path), sidecar.originalPath);
        }
        try {
          await rename(path, file.originalPath);
        } catch (error) {
          if (sidecar) {
            await rename(sidecar.originalPath, this.sidecarPath(path));
          }
          throw error;
        }
        consumed = true;
        return this.assetMediaService.uploadAsset(auth, dto.fields, file, sidecar);
      });
    } finally {
      // a failure that left the part in place is retryable, so only a consumed part caches its result
      if (consumed) {
        const finish = this.finishes.get(path);
        setTimeout(() => {
          if (this.finishes.get(path) === finish) {
            this.finishes.delete(path);
          }
        }, FINISH_RESULT_TTL_MS).unref();
      } else {
        this.finishes.delete(path);
      }
    }
  }

  private async prepareFile(auth: AuthDto, path: string, dto: ChunkedUploadFinishDto, sidecar: boolean) {
    const expected = sidecar ? dto.sidecar! : dto;
    const size = await this.getPartSize(path);
    if (size === undefined) {
      throw new NotFoundException('Chunked upload not found');
    }
    if (size !== expected.size) {
      throw new ConflictException({ size, ...(sidecar && { sidecar: true }) });
    }

    const checksum = await this.cryptoRepository.hashFile(path);
    if (expected.checksum && expected.checksum !== checksum.toString('hex')) {
      await unlink(path);
      throw new BadRequestException('Upload checksum mismatch');
    }

    const file: UploadFile = {
      uuid: randomUUID(),
      checksum,
      originalPath: path,
      originalName: sidecar ? `${dto.originalFileName}.xmp` : dto.originalFileName,
      size,
    };
    const request: UploadRequest = {
      auth,
      fieldName: sidecar ? UploadFieldName.SIDECAR_DATA : UploadFieldName.ASSET_DATA,
      body: sidecar ? {} : dto.fields,
      file,
    };
    this.assetMediaService.canUploadFile(request);
    file.originalPath = join(
      this.assetMediaService.getUploadFolder(request),
      this.assetMediaService.getUploadFilename(request),
    );
    return file;
  }

  private sidecarPath(path: string) {
    return `${path}.xmp.part`;
  }

  private async withLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
    if (this.locks.has(path)) {
      throw new HttpException('Chunked upload is in progress', HttpStatus.LOCKED);
    }

    this.locks.add(path);
    try {
      return await fn();
    } finally {
      this.locks.delete(path);
    }
  }

  private requireQuota(auth: AuthDto, size: number) {
    const { quotaSizeInBytes, quotaUsageInBytes } = auth.user;
    if (quotaSizeInBytes !== null && quotaSizeInBytes < quotaUsageInBytes + size) {
      throw new BadRequestException('Quota has been exceeded!');
    }
  }

  private getPartPath(auth: AuthDto, id: string) {
    const name = auth.sharedLink ? `${auth.sharedLink.id}-${id}` : id;
    return join(StorageCore.getFolderLocation(StorageFolder.Upload, auth.user.id), 'chunked', `${name}.part`);
  }

  private async getPartSize(path: string): Promise<number | undefined> {
    try {
      const { size } = await stat(path);
      return size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
  }

  private async removeStaleParts(currentPath: string) {
    const folder = dirname(currentPath);
    const cutoff = Date.now() - STALE_PART_MS;
    const names = await readdir(folder).catch(() => []);
    for (const name of names) {
      const path = join(folder, name);
      const assetPath = path.replace(/\.xmp\.part$/, '');
      if (!name.endsWith('.part') || path === currentPath || this.locks.has(assetPath)) {
        continue;
      }

      const { mtimeMs } = await stat(path);
      if (mtimeMs >= cutoff || this.locks.has(assetPath)) {
        continue;
      }

      this.logger.log(`Removing stale chunked upload ${path}`);
      await unlink(path);
    }
  }
}
