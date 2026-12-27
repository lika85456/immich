import { BadRequestException, Body, Controller, Headers, HttpStatus, Param, Post, Put, Req, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { type Request, type Response } from 'express';
import { AssetMediaStatus } from 'src/dtos/asset-media-response.dto.js';
import { type AuthDto } from 'src/dtos/auth.dto.js';
import {
  ChunkedUploadFinishDto,
  ChunkedUploadHeaderDto,
  ChunkedUploadHeaderSchema,
  ChunkedUploadParamDto,
  ChunkedUploadSizeDto,
} from 'src/dtos/chunked-upload.dto.js';
import { Permission } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { ChunkedUploadFinishResponse, ChunkedUploadService } from 'src/services/chunked-upload.service.js';

const finishStatus: Record<ChunkedUploadFinishResponse['status'], HttpStatus> = {
  processing: HttpStatus.ACCEPTED,
  [AssetMediaStatus.CREATED]: HttpStatus.CREATED,
  [AssetMediaStatus.DUPLICATE]: HttpStatus.OK,
};

// Fork-only routes for proxies that cap request bodies (Cloudflare Free: 100 MB), kept out of the OpenAPI spec.
@ApiExcludeController()
@Controller('chunked-upload')
export class ChunkedUploadController {
  constructor(private service: ChunkedUploadService) {}

  @Put(':id')
  @Authenticated({ permission: Permission.AssetUpload, sharedLink: true })
  putChunk(
    @Auth() auth: AuthDto,
    @Param() { id }: ChunkedUploadParamDto,
    @Headers() headers: ChunkedUploadHeaderDto,
    @Req() req: Request,
  ): Promise<ChunkedUploadSizeDto> {
    return this.append(auth, id, headers, req, false);
  }

  @Put(':id/sidecar')
  @Authenticated({ permission: Permission.AssetUpload })
  putSidecarChunk(
    @Auth() auth: AuthDto,
    @Param() { id }: ChunkedUploadParamDto,
    @Headers() headers: ChunkedUploadHeaderDto,
    @Req() req: Request,
  ): Promise<ChunkedUploadSizeDto> {
    return this.append(auth, id, headers, req, true);
  }

  private append(auth: AuthDto, id: string, headers: ChunkedUploadHeaderDto, req: Request, sidecar: boolean) {
    const parsed = ChunkedUploadHeaderSchema.safeParse(headers);
    if (!parsed.success) {
      throw new BadRequestException({ message: 'Validation failed', errors: parsed.error.issues });
    }
    headers = parsed.data;

    // a JSON or form body would already be consumed by the body parsers
    if (req.is('application/octet-stream') === false) {
      throw new BadRequestException('Content-Type must be application/octet-stream');
    }

    return this.service.putChunk(auth, id, {
      offset: headers['upload-offset'],
      length: headers['upload-length'],
      body: req,
      sidecar,
    });
  }

  @Post(':id/finish')
  @Authenticated({ permission: Permission.AssetUpload, sharedLink: true })
  async finish(
    @Auth() auth: AuthDto,
    @Param() { id }: ChunkedUploadParamDto,
    @Body() dto: ChunkedUploadFinishDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ChunkedUploadFinishResponse> {
    const response = await this.service.finish(auth, id, dto);
    res.status(finishStatus[response.status]);
    return response;
  }
}
