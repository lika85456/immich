import { Kysely } from 'kysely';
import { TransactionHandle } from 'src/database.js';
import { PersonUserRole } from 'src/dtos/person.dto.js';
import {
  AlbumUserRole,
  AssetFileType,
  AssetStatus,
  AssetType,
  AssetVisibility,
  ChecksumAlgorithm,
  MemoryType,
  SharedLinkType,
  SyncEntityType,
  UserMetadataKey,
} from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { ActivityRepository } from 'src/repositories/activity.repository.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { LibraryRepository } from 'src/repositories/library.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MemoryRepository } from 'src/repositories/memory.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { SharedLinkAssetRepository } from 'src/repositories/shared-link-asset.repository.js';
import { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import { SyncCheckpointRepository } from 'src/repositories/sync-checkpoint.repository.js';
import { SyncRepository, type SyncQueryOptions } from 'src/repositories/sync.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { TrashRepository } from 'src/repositories/trash.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { ViewRepository } from 'src/repositories/view-repository.js';
import type { DB } from 'src/schema/index.js';
import { ImmichSqliteDialect } from 'src/sqlite/dialect.js';

describe('SQLite library repositories', () => {
  let db: Kysely<DB>;
  let ownerId: string;
  let viewerId: string;
  let clusterGroupId: string;
  const taken = new Date('2024-02-29T23:59:59.999Z');

  beforeEach(async () => {
    vi.stubEnv('IMMICH_MEDIA_BUCKET', 'test');
    db = new Kysely<DB>({ dialect: new ImmichSqliteDialect(':memory:') });
    const users = new UserRepository(db);
    const group = await db.insertInto('cluster_group').defaultValues().returning('id').executeTakeFirstOrThrow();
    clusterGroupId = group.id;
    const owner = await users.create({ name: 'Owner', email: 'owner@example.org', clusterGroupId, oauthId: 'owner' });
    const viewer = await users.create({ name: 'Viewer', email: 'viewer@example.org', clusterGroupId });
    ownerId = owner.id;
    viewerId = viewer.id;
  });

  afterEach(async () => {
    await db.destroy();
    vi.unstubAllEnvs();
  });

  const addAsset = async (originalPath: string, livePhotoVideoId?: string) => {
    const { id } = await db
      .insertInto('asset')
      .values({
        ownerId,
        originalPath,
        originalFileName: originalPath.split('/').at(-1)!,
        type: AssetType.Image,
        checksum: Buffer.from(originalPath),
        checksumAlgorithm: ChecksumAlgorithm.sha1File,
        fileCreatedAt: taken,
        fileModifiedAt: taken,
        localDateTime: taken,
        livePhotoVideoId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('asset_exif')
      .values({ assetId: id, fileSizeInByte: 123, tags: ['trip'] })
      .execute();
    return id;
  };

  it('creates albums atomically, sorts users by role and keeps asset membership idempotent', async () => {
    const albums = new AlbumRepository(db);
    const users = [
      { userId: viewerId, role: AlbumUserRole.Editor },
      { userId: ownerId, role: AlbumUserRole.Owner },
    ];
    const assetId = await addAsset('/a');
    await expect(albums.create({ albumName: 'Failed' }, [assetId, 'missing'], users, ownerId)).rejects.toThrow();
    expect(await albums.getAllIds(ownerId)).toEqual([]);
    const album = await albums.create({ albumName: 'Trip' }, [assetId, assetId], users, viewerId);
    expect(album.albumUsers.map(({ user }) => user.id)).toEqual([ownerId, viewerId]);
    await albums.addAssetIds(
      album.id,
      Array.from({ length: 33_000 }, () => assetId),
    );
    expect(await albums.getMetadataForIds([album.id])).toMatchObject([
      {
        assetCount: 1,
        startDate: new Date('2024-02-29'),
        endDate: new Date('2024-02-29'),
        lastModifiedAssetTimestamp: expect.any(Date),
      },
    ]);
    expect(await albums.getById(album.id)).toMatchObject({ albumUsers: album.albumUsers, sharedLinks: [] });
    expect(await albums.getAll(ownerId, { isShared: true })).toHaveLength(1);
    expect(await albums.update(album.id, { albumName: 'Holiday' }, viewerId)).toMatchObject({
      albumName: 'Holiday',
      albumUsers: album.albumUsers,
    });
    const targetAssetId = await addAsset('/b');
    await albums.copyAlbums({ sourceAssetId: assetId, targetAssetId });
    expect(await albums.getAssetIds(album.id, [targetAssetId])).toEqual(new Set([targetAssetId]));
    expect(await albums.updateThumbnails()).toBe(1);
    const activities = new ActivityRepository(db);
    await activities.create({ userId: viewerId, albumId: album.id, assetId, isLiked: true });
    expect(await activities.search({ albumId: album.id })).toMatchObject([{ isLiked: true, user: { id: viewerId } }]);
    expect(await activities.getStatistics({ albumId: album.id })).toEqual({ comments: 0, likes: 1 });
  });

  it('limits album and link access to requested live photo components and excludes deleted albums', async () => {
    const albums = new AlbumRepository(db);
    const access = new AccessRepository(db).asset;
    const links = new SharedLinkRepository(db);
    const video = await addAsset('/video');
    const photo = await addAsset('/photo', video);
    const other = await addAsset('/other');
    const target = new Set([video, other]);
    const album = await albums.create(
      { albumName: 'Trip' },
      [photo],
      [{ userId: ownerId, role: AlbumUserRole.Owner }],
      ownerId,
    );
    expect(await access.checkAlbumAccess(viewerId, target)).toEqual(new Set());
    await new AlbumUserRepository(db).create({ albumId: album.id, userId: viewerId });
    expect(await access.checkAlbumAccess(viewerId, target)).toEqual(new Set([video]));
    const shared = await links.create({
      userId: ownerId,
      type: SharedLinkType.Album,
      albumId: album.id,
      key: Buffer.from('album'),
      allowUpload: false,
    });
    expect(await access.checkSharedLinkAccess(shared.id, target)).toEqual(new Set([video]));
    expect(await links.get(ownerId, shared.id)).toMatchObject({
      album: { id: album.id, albumUsers: [{ user: { id: ownerId } }] },
    });
    expect(await links.getByKey(shared.key)).toMatchObject({ user: { id: ownerId } });
    expect(await links.get(viewerId, shared.id)).toBeUndefined();
    await albums.softDeleteAll(ownerId);
    expect(await access.checkAlbumAccess(viewerId, target)).toEqual(new Set());
    expect(await access.checkSharedLinkAccess(shared.id, target)).toEqual(new Set());
    expect(await links.getAll({ userId: ownerId })).toEqual([]);
    const link = await links.create({
      userId: ownerId,
      type: SharedLinkType.Individual,
      assetIds: [photo],
      key: Buffer.from('photo'),
      allowUpload: false,
    });
    expect(link.assets).toMatchObject([{ id: photo, exifInfo: { tags: ['trip'] } }]);
    expect(await links.get(ownerId, link.id)).toMatchObject({ assets: link.assets, album: null });
    expect(await links.getAll({ userId: ownerId })).toMatchObject([{ assets: [{ id: photo }] }]);
    expect(await access.checkSharedLinkAccess(link.id, target)).toEqual(new Set([video]));
    const memberships = new SharedLinkAssetRepository(db);
    await memberships.copySharedLinks({ sourceAssetId: photo, targetAssetId: other });
    expect(await memberships.remove(link.id, [other])).toEqual([other]);
    expect(await links.addAssets(link.id, [other, other])).toEqual([{ assetId: other }]);
  });

  it('preserves tag ancestry through upserts and recursive renames', async () => {
    const tags = new TagRepository(db, new LoggingRepository(undefined, undefined));
    const root = await tags.create({ userId: ownerId, value: 'A' });
    const child = await tags.create({ userId: ownerId, value: 'A/B', parentId: root.id });
    const leaf = { userId: ownerId, value: 'A/B/C', parentId: child.id };
    const tag = await tags.upsertValue(leaf);
    expect(await tags.upsertValue(leaf)).toMatchObject({ id: tag.id });
    const assetId = await addAsset('/a');
    await tags.addAssetIds(tag.id, [assetId]);
    await tags.update(root.id, { value: 'X' });
    expect(await tags.get(tag.id)).toMatchObject({ value: 'X/B/C' });
    expect(await tags.getAssetIdsByTagId(root.id)).toEqual([assetId]);
    await tags.deleteEmptyTags();
    expect(await tags.getAll(ownerId)).toHaveLength(3);
  });

  it('matches exact, case-sensitive directories with literal LIKE metacharacters', async () => {
    const views = new ViewRepository(db);
    const b = await addAsset('/A%_/b.jpg');
    const a = await addAsset('/A%_/a.jpg');
    await addAsset('/A%_/folder/c.jpg');
    await addAsset('/a%_/d.jpg');
    expect(await views.getUniqueOriginalPaths(ownerId)).toEqual(['/A%_', '/A%_/folder', '/a%_']);
    const assets = await views.getAssetsByOriginalPath(ownerId, '/A%_/');
    expect(assets.map(({ id }) => id)).toEqual([a, b]);
  });

  it('checks paired owner and person IDs with the requested sharing role', async () => {
    const people = new AccessRepository(db).person;
    const { id: personGroupId } = await db
      .insertInto('person_group')
      .values({ clusterGroupId })
      .returning('id')
      .executeTakeFirstOrThrow();
    const person = { ownerId, personGroupId };
    await db.insertInto('person').values(person).execute();
    await db
      .insertInto('person_user')
      .values({ sharedById: ownerId, sharedWithId: viewerId, personGroupId, role: PersonUserRole.Read })
      .execute();
    const targets = new Set([person, { ownerId: 'other', personGroupId }, { ownerId, personGroupId: 'other' }]);
    expect(await people.checkAccess(ownerId, targets, [PersonUserRole.Admin])).toEqual(new Set([person]));
    expect(await people.checkAccess(viewerId, targets, [PersonUserRole.Read])).toEqual(new Set([person]));
    expect(await people.checkAccess(viewerId, targets, [PersonUserRole.Write])).toEqual(new Set());
  });

  it('uses the entire local calendar day for birthday memories and removes hidden assets', async () => {
    const memories = new MemoryRepository(db);
    const assetId = await addAsset('/birthday');
    const { id: personGroupId } = await db
      .insertInto('person_group')
      .values({ clusterGroupId })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db.insertInto('asset_face').values({ personGroupId, assetId }).execute();
    await db.insertInto('asset_file').values({ assetId, type: AssetFileType.Preview, path: 'preview' }).execute();
    const date = { year: 2024, month: 2, day: 29 };
    expect(await memories.getPersonAssetsByDate(ownerId, personGroupId, date, 10)).toEqual([{ id: assetId }]);
    expect(
      await memories.getPersonBirthdayYears(ownerId, personGroupId, date, { year: 2024, month: 3, day: 1 }),
    ).toEqual([2024]);
    expect(await memories.getPersonBirthdayYears(ownerId, personGroupId, date, date)).toEqual([]);
    const memory = await memories.create(
      { ownerId, memoryAt: taken, data: { year: 2024 }, type: MemoryType.OnThisDay },
      new Set([assetId]),
    );
    expect(await memories.search(ownerId, {})).toMatchObject([
      { id: memory.id, assets: [{ id: assetId }], data: { year: 2024 } },
    ]);
    await db.updateTable('asset').set({ visibility: AssetVisibility.Hidden }).where('id', '=', assetId).execute();
    await memories.cleanup();
    expect(await memories.getAssetIds(memory.id, [assetId])).toEqual(new Set());
  });

  it('round-trips metadata, partner users, binary session tokens and OAuth revocations', async () => {
    const users = new UserRepository(db);
    const partners = new PartnerRepository(db);
    const sessions = new SessionRepository(db);
    const metadata = { key: UserMetadataKey.Onboarding, value: { isOnboarded: true } } as const;
    await users.upsertMetadata(ownerId, metadata);
    expect(await users.update(ownerId, { name: 'Alice' })).toMatchObject({ metadata: [metadata] });
    const ids = { sharedById: ownerId, sharedWithId: viewerId };
    expect(await partners.create(ids)).toMatchObject({ sharedBy: { name: 'Alice' }, sharedWith: { id: viewerId } });
    expect(await partners.update(ids, { inTimeline: true })).toMatchObject({ inTimeline: true });
    const token = Buffer.from([255, 0, 1]);
    const session = await sessions.create({ userId: ownerId, token, oauthSid: 'one' });
    const second = await sessions.create({ userId: ownerId, token: Buffer.from('second'), oauthSid: 'two' });
    const viewer = await sessions.create({ userId: viewerId, token: Buffer.from('third'), oauthSid: 'one' });
    expect(await sessions.getByToken(token)).toMatchObject({ id: session.id, user: { id: ownerId } });
    expect(await sessions.invalidateOAuth({ oauthId: 'owner', oauthSid: 'one' })).toEqual([session.id]);
    expect(await sessions.invalidateOAuth({ oauthId: 'owner' })).toEqual([second.id]);
    expect(await sessions.get(viewer.id)).toBeDefined();
    expect(await sessions.invalidateOAuth({ oauthSid: 'one' })).toEqual([viewer.id]);
  });

  it('streams album changes once per user, applies checkpoints and cleans old audit entries', async () => {
    const sync = new SyncRepository(db);
    const checkpoints = new SyncCheckpointRepository(db);
    const sessions = new SessionRepository(db);
    const albums = new AlbumRepository(db);
    const assetId = await addAsset('/a');
    const album = await albums.create(
      { albumName: 'Trip' },
      [assetId],
      [
        { userId: ownerId, role: AlbumUserRole.Owner },
        { userId: viewerId, role: AlbumUserRole.Viewer },
      ],
      ownerId,
    );
    const read = async <T>(query: (options: SyncQueryOptions) => AsyncIterable<T>) => {
      await using trx = new TransactionHandle(await db.startTransaction().execute());
      const { nowId } = await checkpoints.getNow(trx);
      expect(nowId).toMatch(/^[a-f0-9-]{14}7/);
      const rows = await Array.fromAsync(
        query({ trx, userId: viewerId, nowId: 'ffffffff-ffff-ffff-ffff-ffffffffffff' }),
      );
      await trx.commit();
      return rows;
    };
    const updates = await read((options) => sync.album.getUpserts(options));
    expect(updates).toMatchObject([{ id: album.id, name: 'Trip' }]);
    const type = SyncEntityType.AlbumV1;
    const ack = { type, updateId: updates[0].updateId };
    expect(await read((options) => sync.album.getUpserts({ ...options, ack }))).toEqual([]);
    expect(await read((options) => sync.albumAsset.getCreates(options))).toMatchObject([
      { id: assetId, isFavorite: false },
    ]);
    const { id: sessionId } = await sessions.create({ userId: viewerId, token: Buffer.from('sync') });
    await checkpoints.upsertAll([{ sessionId, type, ack: 'first' }]);
    await checkpoints.upsertAll([{ sessionId, type, ack: 'second' }]);
    expect(await checkpoints.getAll(sessionId)).toEqual([{ type, ack: 'second' }]);
    await sessions.resetSyncProgress(sessionId);
    expect(await checkpoints.getAll(sessionId)).toEqual([]);
    await new AlbumUserRepository(db).delete({ albumId: album.id, userId: viewerId });
    expect(await read((options) => sync.album.getDeletes(options))).toMatchObject([{ albumId: album.id }]);
    await db
      .updateTable('album_audit')
      .set({ deletedAt: new Date(0) })
      .execute();
    await sync.album.cleanupAuditTable(30);
    expect(await read((options) => sync.album.getDeletes(options))).toEqual([]);
  });

  it('round-trips library paths, counts stored bytes and restores or empties trash', async () => {
    const libraries = new LibraryRepository(db);
    const trash = new TrashRepository(db);
    const users = new UserRepository(db);
    const library = await libraries.create({
      ownerId,
      name: 'External',
      importPaths: ['/mnt'],
      exclusionPatterns: ['*.tmp'],
    });
    expect(await libraries.get(library.id)).toMatchObject({ importPaths: ['/mnt'], exclusionPatterns: ['*.tmp'] });
    expect(await libraries.getStatistics(library.id)).toEqual({ photos: 0, videos: 0, usage: 0, total: 0 });
    const id = await addAsset('/a');
    await users.syncUsage(ownerId);
    expect(await users.get(ownerId, {})).toMatchObject({ quotaUsageInBytes: 123 });
    await db.updateTable('asset').set({ libraryId: library.id }).where('id', '=', id).execute();
    expect(await libraries.getStatistics(library.id)).toEqual({ photos: 1, videos: 0, usage: 123, total: 1 });
    expect(await Array.fromAsync(libraries.streamAssetIds(library.id))).toEqual([{ id }]);
    const remove = () =>
      db.updateTable('asset').set({ status: AssetStatus.Trashed, deletedAt: taken }).where('id', '=', id).execute();
    await remove();
    expect(await trash.restore(viewerId)).toBe(0);
    expect(await trash.restoreAll([id])).toBe(1);
    await remove();
    expect(await trash.empty(ownerId)).toBe(1);
    expect(await Array.fromAsync(trash.getDeletedIds())).toEqual([{ id }]);
  });
});
