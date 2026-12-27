import { Kysely, type Insertable } from 'kysely';
import { randomUUID } from 'node:crypto';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { AssetEditAction } from 'src/dtos/editing.dto.js';
import {
  AssetFileType,
  AssetOrderBy,
  AssetType,
  AssetVisibility,
  CalendarHeatmapType,
  ChecksumAlgorithm,
  IntegrityReport,
  VideoCodec,
} from 'src/enum.js';
import { AssetEditRepository } from 'src/repositories/asset-edit.repository.js';
import { AssetFileRepository } from 'src/repositories/asset-file.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { DownloadRepository } from 'src/repositories/download.repository.js';
import { IntegrityRepository } from 'src/repositories/integrity.repository.js';
import { StackRepository } from 'src/repositories/stack.repository.js';
import { VideoStreamRepository } from 'src/repositories/video-stream.repository.js';
import type { DB } from 'src/schema/index.js';
import { ImmichSqliteDialect } from 'src/sqlite/dialect.js';
import { isAssetChecksumConstraint, isVideoStreamSessionPkConstraint } from 'src/utils/database.js';

describe('SQLite asset repositories', () => {
  let db: Kysely<DB>;
  let assets: AssetRepository;
  let jobs: AssetJobRepository;
  let ownerId: string;
  let auth: AuthDto;
  const taken = new Date('2024-02-29T22:15:00.123Z');

  beforeEach(async () => {
    vi.stubEnv('IMMICH_MEDIA_BUCKET', 'test');
    db = new Kysely<DB>({ dialect: new ImmichSqliteDialect(':memory:') });
    assets = new AssetRepository(db);
    jobs = new AssetJobRepository(db);
    const group = await db.insertInto('cluster_group').values({ name: null }).returning('id').executeTakeFirstOrThrow();
    const user = await db
      .insertInto('user')
      .values({ name: 'Owner', email: 'owner@example.test', clusterGroupId: group.id })
      .returning('id')
      .executeTakeFirstOrThrow();
    ownerId = user.id;
    auth = { user } as AuthDto;
  });

  afterEach(async () => {
    await db.destroy();
    vi.unstubAllEnvs();
  });

  const row = (options: Partial<Insertable<DB['asset']>> = {}): Insertable<DB['asset']> => ({
    ownerId,
    type: AssetType.Image,
    checksum: Buffer.from(randomUUID()),
    checksumAlgorithm: ChecksumAlgorithm.sha1File,
    originalPath: '/images/photo.jpg',
    originalFileName: 'photo.jpg',
    fileCreatedAt: taken,
    fileModifiedAt: taken,
    localDateTime: taken,
    createdAt: new Date('2025-01-01T00:00:00Z'),
    ...options,
  });

  const create = async (options?: Partial<Insertable<DB['asset']>>) => {
    const asset = await assets.create(row(options));
    await assets.upsertExif({
      exif: { assetId: asset.id, city: 'Pune', country: 'India', latitude: 18, longitude: 179, fileSizeInByte: 123 },
      lockedPropertiesBehavior: 'override',
    });
    return asset;
  };

  it('orders timeline arrays by local day with fractional offsets, binary hashes and optional metadata', async () => {
    const first = await create({
      isFavorite: true,
      width: 3,
      height: 2,
      thumbhash: Buffer.from([255, 0, 3]),
      localDateTime: new Date('2024-03-01T03:45:00.123Z'),
    });
    const second = await create({
      fileCreatedAt: new Date('2024-03-01T02:00:00Z'),
      localDateTime: new Date('2024-03-01T01:00:00Z'),
    });
    await create({ visibility: AssetVisibility.Hidden });
    const options = {
      userIds: [ownerId],
      withCoordinates: true,
      bbox: { west: 175, east: -175, south: -20, north: 20 },
    };
    expect(await assets.getTimeBuckets(options, auth)).toEqual([{ timeBucket: '2024-03-01', count: 2 }]);
    const result = await assets.getTimeBucket('2024-03-01', options, auth);
    expect(JSON.parse(result.assets)).toMatchObject({
      id: [second.id, first.id],
      localOffsetHours: [-1, 5.5],
      isFavorite: [false, true],
      isImage: [true, true],
      isTrashed: [false, false],
      thumbhash: [null, '/wAD'],
      ratio: [1, 1.5],
      latitude: [18, 18],
      city: ['Pune', 'Pune'],
    });
    const empty = await assets.getTimeBucket('2024-02-01', { userIds: [ownerId] }, {
      ...auth,
      sharedLink: { showExif: false },
    } as AuthDto);
    expect(JSON.parse(empty.assets)).toMatchObject({ id: [], isTrashed: [], localOffsetHours: [] });
    expect(JSON.parse(empty.assets)).not.toHaveProperty('city');
    const uploaded = await assets.getTimeBucket('2025-01-01T00:00:00.000Z', { orderBy: AssetOrderBy.CreatedAt }, auth);
    expect(JSON.parse(uploaded.assets).id).toEqual([second.id, first.id]);
    expect(
      await assets.getCalendarHeatmap(ownerId, {
        from: new Date('2024-03-01'),
        to: new Date('2024-04-01'),
        type: CalendarHeatmapType.Taken,
      }),
    ).toEqual([{ date: new Date('2024-03-01'), count: 2 }]);
    const cities = await assets.getAssetIdByCity(ownerId, { minAssetsPerField: 2, maxFields: 10 });
    expect(cities.items).toHaveLength(1);
  });

  it('preserves locked fields during re-extraction, merges locks, shifts dates and unlocks to null', async () => {
    const { id: assetId } = await create();
    await assets.upsertExif({
      exif: { assetId, description: 'manual', lockedProperties: ['description'], dateTimeOriginal: taken },
      lockedPropertiesBehavior: 'append',
    });
    await assets.upsertExif({
      exif: { assetId, description: 'overwrite', rating: 5, tags: ['one', 'two'] },
      lockedPropertiesBehavior: 'skip',
    });
    await assets.updateAllExif([assetId], { rating: 4 });
    await assets.updateAllExif([assetId], { rating: 3 });
    expect(await jobs.getLockedPropertiesForMetadataExtraction(assetId)).toEqual(['description', 'rating']);
    const locked = await assets.getById(assetId, { exifInfo: true });
    expect(locked?.exifInfo).toMatchObject({
      description: 'manual',
      rating: 3,
      tags: ['one', 'two'],
    });
    const shifted = await assets.updateDateTimeOriginal([assetId], 165, 'UTC+02:45');
    expect(shifted[0].dateTimeOriginal).toEqual(new Date('2024-03-01T01:00:00.123Z'));
    await assets.unlockProperties(assetId, ['description', 'rating', 'dateTimeOriginal', 'timeZone']);
    const unlocked = await assets.getById(assetId, { exifInfo: true });
    expect(unlocked?.exifInfo?.lockedProperties).toBeNull();
  });

  it('hydrates stacks with nested EXIF, filters non-primary assets and returns the deletion job payload', async () => {
    const a = await create();
    const b = await create();
    const stacks = new StackRepository(db);
    const stack = await stacks.create({ ownerId }, [a.id, b.id]);
    expect(stack.assets).toHaveLength(2);
    expect(stack.assets[0].exifInfo?.city).toBe('Pune');
    const updated = await stacks.update(stack.id, { primaryAssetId: b.id });
    expect(updated.assets[0].tags).toEqual([]);
    const primary = await assets.getById(b.id, { stack: { assets: true } });
    expect(primary?.stack?.assets).toMatchObject([{ id: a.id }]);
    const deletion = await jobs.getForAssetDeletion(b.id);
    expect(deletion?.stack).toEqual({
      id: stack.id,
      primaryAssetId: b.id,
      assets: [{ id: a.id }],
    });
    expect(await assets.getTimeBuckets({ withStacked: true }, auth)).toEqual([{ timeBucket: '2024-02-01', count: 1 }]);
    const result = await assets.getTimeBucket('2024-02-01', { withStacked: true }, auth);
    expect(JSON.parse(result.assets)).toMatchObject({ id: [b.id], stack: [[stack.id, '2']] });
    await stacks.delete(stack.id);
    expect(await assets.getById(b.id, { stack: { assets: true } })).toMatchObject({ stack: null });
  });

  it('identifies duplicate uploads and concurrent session requests without masking unrelated failures', async () => {
    const source = row();
    const { id: assetId } = await assets.create(source);
    await expect(assets.create(source)).rejects.toSatisfy(isAssetChecksumConstraint);
    await expect(assets.create(row({ id: assetId }))).rejects.not.toSatisfy(isAssetChecksumConstraint);

    const streams = new VideoStreamRepository(db);
    const session = { id: randomUUID(), assetId, expiresAt: taken };
    await streams.createSession(session);
    await expect(streams.createSession(session)).rejects.toSatisfy(isVideoStreamSessionPkConstraint);
    await expect(streams.createSession({ assetId: randomUUID(), expiresAt: taken })).rejects.not.toSatisfy(
      isVideoStreamSessionPkConstraint,
    );
  });

  it('updates stream metadata atomically and round-trips keyframe arrays and session expiration', async () => {
    const { id: assetId } = await create({ type: AssetType.Video });
    const streams = new VideoStreamRepository(db);
    const audio = { assetId, index: 1, codecName: 'aac', bitrate: 128_000 };
    const video = {
      assetId,
      index: 0,
      codecName: 'h264',
      bitrate: 300_000,
      frameCount: 60,
      timeBase: 1000,
      timeBaseNum: 1,
      colorPrimaries: 1,
      colorMatrix: 1,
      colorTransfer: 1,
      formatName: 'mp4',
      formatLongName: 'MP4',
      pixelFormat: 'yuv420p',
    };
    const keyframes = {
      assetId,
      pts: [0, 1000],
      accDuration: [0, 1000],
      ownDuration: [33, 33],
      totalDuration: 2000,
      packetCount: 60,
      outputFrames: 60,
    };
    const exif = { assetId, orientation: '6', exifImageWidth: 640, exifImageHeight: 360 };
    await assets.upsertExif({ exif, audio, video, keyframes, lockedPropertiesBehavior: 'skip' });
    await assets.upsertExif({
      exif,
      audio: { ...audio, bitrate: 96_000 },
      video: { ...video, frameCount: 61 },
      keyframes: { ...keyframes, pts: [0, 1010] },
      lockedPropertiesBehavior: 'skip',
    });
    await expect(
      assets.upsertExif({ exif: { ...exif, assetId: randomUUID() }, audio, lockedPropertiesBehavior: 'skip' }),
    ).rejects.toThrow();
    expect(await streams.getForTranscoding(assetId)).toMatchObject({
      audioStream: { codecName: 'aac', bitrate: 96_000 },
      videoStream: { width: 640, height: 360, rotation: -90, frameCount: 61 },
      format: { formatName: 'mp4' },
      packets: { keyframePts: [0, 1010], keyframeOwnDuration: [33, 33] },
    });
    const { id: sessionId } = await streams.createSession({ assetId, expiresAt: new Date(Date.now() + 60_000) });
    const { id: variantId } = await streams.createVariant({
      sessionId,
      resolution: 360,
      bitrate: 300_000,
      codec: VideoCodec.H264,
    });
    await streams.createSegment({ variantId, index: 0, durationUs: 1_000_000 });
    expect(await streams.getSegment(variantId, 0)).toMatchObject({ durationUs: 1_000_000 });
    expect(await streams.getForMediaPlaylist(assetId, sessionId)).toEqual(await streams.getForMainPlaylist(assetId));
    await streams.extendSession(sessionId, new Date(0));
    expect(await streams.getExpiredSessions()).toEqual([{ id: sessionId, ownerId }]);
    expect(await streams.getSession(sessionId)).toBeUndefined();
    await streams.deleteSession(sessionId);
    expect(await streams.getVariant(variantId)).toBeUndefined();
  });

  it('streams pending jobs and limits on-this-day memories to twenty previews per prior year', async () => {
    const ids = await assets.createAll(
      Array.from({ length: 21 }, () => row({ thumbhash: Buffer.from([1]), originalFileName: 'a.HEIC' })),
    );
    const other = await create({ localDateTime: new Date('2020-02-29') });
    const all = [...ids, other.id];
    await assets.upsertJobStatus(...all.map((assetId) => ({ assetId, metadataExtractedAt: taken })));
    await assets.upsertFiles(
      all.flatMap((assetId) =>
        [AssetFileType.Preview, AssetFileType.Thumbnail].map((type) => ({ assetId, type, path: '/' + assetId + type })),
      ),
    );
    expect(await Array.fromAsync(jobs.streamForThumbnailJob({ force: false, fullsizeEnabled: false }))).toEqual([
      { id: other.id, isEdited: false },
    ]);
    expect(await Array.fromAsync(jobs.streamForThumbnailJob({ force: false, fullsizeEnabled: true }))).toHaveLength(22);
    expect(await Array.fromAsync(jobs.streamForEncodeClip())).toHaveLength(22);
    expect(await Array.fromAsync(jobs.streamForMetadataExtraction())).toEqual([]);
    const memories = await assets.getByDayOfYear([ownerId], { year: 2028, month: 2, day: 29 });
    expect(memories.map(({ year, assets }) => [year, assets.length])).toEqual([
      [2024, 20],
      [2020, 1],
    ]);
    expect(memories[1].assets[0].id).toBe(other.id);
    expect(await assets.getByDayOfYear([ownerId], { year: 2020, month: 2, day: 29 })).toEqual([]);
    expect(await jobs.getForDetectFacesJob(other.id)).toMatchObject({
      faces: [],
      previewFile: { type: AssetFileType.Preview },
    });
    expect(await jobs.getForGenerateThumbnailJob(other.id)).toMatchObject({
      edits: [],
      videoStream: null,
      format: null,
    });
  });

  it('round-trips edits and metadata and retrieves all relations after an update', async () => {
    const { id, checksum } = await create();
    const edits = new AssetEditRepository(db);
    const edit = { action: AssetEditAction.Rotate, parameters: { angle: 90 } } as const;
    expect(await edits.replaceAll(id, [edit])).toMatchObject([edit]);
    expect(await edits.getAll(id)).toMatchObject([edit]);
    expect(await assets.update({ id, isFavorite: true })).toMatchObject({
      isFavorite: true,
      isEdited: true,
      faces: [],
      edits: [edit],
      exifInfo: { city: 'Pune' },
    });
    expect(
      await assets.getById(id, {
        faces: { person: true, viewingUserId: ownerId },
        owner: true,
        library: true,
        smartSearch: true,
        tags: true,
        files: true,
      }),
    ).toMatchObject({ owner: { id: ownerId }, library: null, smartSearch: null, tags: [], files: [], faces: [] });
    const entry = { key: 'custom', value: { nested: [1, false, '{text}'] } };
    expect(await assets.upsertMetadata(id, [entry])).toMatchObject([entry]);
    expect(await assets.getMetadata(id)).toMatchObject([entry]);
    expect(await assets.getByChecksum({ ownerId, checksum })).toMatchObject({ id, checksum });
    await edits.replaceAll(id, []);
    expect(await assets.getById(id)).toMatchObject({ isEdited: false });
  });

  it('streams downloads, integrity checksums, and original and generated file paths', async () => {
    const { id: assetId, checksum, originalPath } = await create();
    const downloads = new DownloadRepository(db);
    const files = new AssetFileRepository(db);
    const integrity = new IntegrityRepository(db);
    await assets.upsertFile({ assetId, type: AssetFileType.Preview, path: '/preview.jpg', isProgressive: true });
    const [preview] = await files.search({ assetId, isProgressive: true });
    expect(preview.isProgressive).toBe(true);
    expect(await Array.fromAsync(downloads.downloadAssetIds([assetId]))).toEqual([
      { id: assetId, livePhotoVideoId: null, size: 123 },
    ]);
    expect(await Array.fromAsync(downloads.downloadUserId(ownerId))).toHaveLength(1);
    expect(await Array.fromAsync(integrity.streamAssetChecksums())).toMatchObject([{ assetId, checksum }]);
    const report = await integrity.create({
      type: IntegrityReport.MissingFile,
      path: preview.path,
      fileAssetId: preview.id,
    });
    expect(await Array.fromAsync(integrity.streamAssetPathsForMissingFiles())).toEqual(
      expect.arrayContaining([
        { assetId, path: originalPath, fileAssetId: null, reportId: null },
        { assetId: null, path: preview.path, fileAssetId: preview.id, reportId: report.id },
      ]),
    );
    expect(await integrity.getTrackedPaths([originalPath, preview.path])).toHaveLength(2);
    expect(await files.delete(preview.id)).toBe(true);
    const summary = await integrity.getIntegrityReportSummary();
    expect(summary[IntegrityReport.MissingFile]).toBe(0);
  });

  it('streams external library scan pages and marks absent originals offline', async () => {
    const { id: libraryId } = await db
      .insertInto('library')
      .values({ ownerId, name: 'Photos', importPaths: [], exclusionPatterns: [] })
      .returning('id')
      .executeTakeFirstOrThrow();
    const existing = await create({ libraryId, isExternal: true, originalPath: '/images/{a,b}.jpg' });
    const { id } = await create({ libraryId, isExternal: true, originalPath: '/images/b.jpg' });
    const pages: string[] = [];
    for await (const page of assets.streamLibraryScan(libraryId)) {
      pages.push(...page.map((row) => row.originalPath));
    }
    expect(pages).toEqual(['/images/b.jpg', '/images/{a,b}.jpg']);
    await assets.setOffline([id], new Date(Date.now() + 60_000));
    expect(await assets.getById(id)).toMatchObject({ isOffline: true, deletedAt: expect.any(Date) });
    expect(await assets.getById(existing.id)).toMatchObject({ isOffline: false });
  });
});
