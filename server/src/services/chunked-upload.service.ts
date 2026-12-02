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
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StorageCore } from 'src/cores/storage.core.js';
import { AssetMediaResponseDto } from 'src/dtos/asset-media-response.dto.js';
import { UploadFieldName } from 'src/dtos/asset-media.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { ChunkedUploadFinishDto, ChunkedUploadSizeDto } from 'src/dtos/chunked-upload.dto.js';
import { StorageFolder } from 'src/enum.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { AssetMediaService } from 'src/services/asset-media.service.js';
import type { UploadFile, UploadRequest } from 'src/types.js';

const STALE_PART_MS = 48 * 60 * 60 * 1000;
const FINISH_WAIT_MS = 20 * 1000;
const FINISH_RESULT_TTL_MS = 60 * 60 * 1000;

export type Chunk = { offset: number; length: number; body: Readable };

export type ChunkedUploadFinishResponse = AssetMediaResponseDto | { status: 'processing' };

const limitBytes = (max: number) =>
  async function* (source: AsyncIterable<Buffer>) {
    let total = 0;
    for await (const chunk of source) {
      total += chunk.length;
      if (total > max) {
        throw new BadRequestException('Chunk ends after Upload-Length');
      }
      yield chunk;
    }
  };

// The size of `<upload>/<userId>/chunked/<id>.part` is the only upload state.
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

  async putChunk(auth: AuthDto, id: string, { offset, length, body }: Chunk): Promise<ChunkedUploadSizeDto> {
    if (offset === 0) {
      this.requireQuota(auth, length);
    }

    const path = this.getPartPath(auth, id);
    return this.withLock(path, async () => {
      if (offset === 0) {
        this.removeStaleParts(path).catch((error) => this.logger.warn(`Failed to remove stale parts: ${error}`));
      }

      const size = (await this.getPartSize(path)) ?? 0;
      if (offset !== size) {
        throw new ConflictException({ size });
      }

      this.storageRepository.mkdirSync(dirname(path));
      const part = createWriteStream(path, { flags: 'a' });
      try {
        await pipeline(body, limitBytes(length - offset), part);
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
        const size = await this.getPartSize(path);
        if (size === undefined) {
          throw new NotFoundException('Chunked upload not found');
        }
        if (size !== dto.size) {
          throw new ConflictException({ size });
        }

        const file: UploadFile = {
          uuid: randomUUID(),
          checksum: await this.cryptoRepository.hashFile(path),
          originalPath: path,
          originalName: dto.originalFileName,
          size,
        };
        const request: UploadRequest = { auth, fieldName: UploadFieldName.ASSET_DATA, body: dto.fields, file };
        this.assetMediaService.canUploadFile(request);
        const originalPath = join(
          this.assetMediaService.getUploadFolder(request),
          this.assetMediaService.getUploadFilename(request),
        );

        await this.storageRepository.rename(path, originalPath);
        consumed = true;
        return this.assetMediaService.uploadAsset(auth, dto.fields, { ...file, originalPath });
      });
    } finally {
      // a failure that left the part in place is retryable, so only a consumed part caches its result
      if (consumed) {
        setTimeout(() => this.finishes.delete(path), FINISH_RESULT_TTL_MS).unref();
      } else {
        this.finishes.delete(path);
      }
    }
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
    return join(StorageCore.getFolderLocation(StorageFolder.Upload, auth.user.id), 'chunked', `${id}.part`);
  }

  private async getPartSize(path: string): Promise<number | undefined> {
    try {
      const { size } = await this.storageRepository.stat(path);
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
    const names = await this.storageRepository.readdir(folder).catch(() => []);
    for (const name of names) {
      const path = join(folder, name);
      if (!name.endsWith('.part') || path === currentPath || this.locks.has(path)) {
        continue;
      }

      const { mtimeMs } = await this.storageRepository.stat(path);
      if (mtimeMs >= cutoff) {
        continue;
      }

      this.logger.log(`Removing stale chunked upload ${path}`);
      await this.storageRepository.unlink(path);
    }
  }
}
