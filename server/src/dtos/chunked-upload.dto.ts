import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { AssetMediaCreateDto } from 'src/dtos/asset-media.dto.js';

export const MAX_UPLOAD_LENGTH = 64 * 1024 ** 3;

const ByteCountSchema = z
  .string()
  .regex(/^\d{1,15}$/)
  .transform(Number);

const ChunkedUploadParamSchema = z.object({
  id: z.string().regex(/^[\da-f]{40}$/, { error: 'Invalid chunked upload id' }),
});

export class ChunkedUploadParamDto extends createZodDto(ChunkedUploadParamSchema) {}

const ChunkedUploadHeaderSchema = z
  .object({
    'upload-offset': ByteCountSchema,
    'upload-length': ByteCountSchema.pipe(z.number().max(MAX_UPLOAD_LENGTH)),
    // optional because a proxy may re-send the body with chunked transfer encoding
    'content-length': ByteCountSchema.optional(),
  })
  .refine((headers) => headers['upload-offset'] + (headers['content-length'] ?? 0) <= headers['upload-length'], {
    error: 'Chunk ends after Upload-Length',
  });

export class ChunkedUploadHeaderDto extends createZodDto(ChunkedUploadHeaderSchema) {}

const ChunkedUploadFinishSchema = z.object({
  originalFileName: z.string().min(1),
  size: z.number().int().positive(),
  fields: AssetMediaCreateDto.schema,
});

export class ChunkedUploadFinishDto extends createZodDto(ChunkedUploadFinishSchema) {}

export type ChunkedUploadSizeDto = { size: number };
