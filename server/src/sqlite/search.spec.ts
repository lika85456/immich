import { Kysely, sql } from 'kysely';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { PersonUserRole } from 'src/dtos/person.dto.js';
import { AssetType } from 'src/enum.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { DuplicateRepository } from 'src/repositories/duplicate.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { OcrRepository } from 'src/repositories/ocr.repository.js';
import { PersonUserRepository } from 'src/repositories/person-user.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import type { DB } from 'src/schema/index.js';
import { ImmichSqliteDialect } from 'src/sqlite/dialect.js';
import { tokenizeForSearch } from 'src/utils/database.js';

const faceVector = (x: number, y: number) => JSON.stringify([x, y, ...Array.from({ length: 510 }, () => 0)]);

describe('SQLite search', () => {
  let db: Kysely<DB>;
  let search: SearchRepository;
  let people: PersonRepository;

  const scope = { userIds: ['one'], lockedOwnerId: 'one', viewingUserId: 'one' };

  beforeEach(async () => {
    vi.stubEnv('IMMICH_MEDIA_BUCKET', 'test');
    db = new Kysely<DB>({ dialect: new ImmichSqliteDialect(':memory:') });
    search = new SearchRepository(db);
    people = new PersonRepository(db);
    await sql`insert into cluster_group (id) values ('first'), ('second')`.execute(db);
    await sql`insert into user (id,email,clusterGroupId) values ('one','one@example.org','first'), ('two','two@example.org','second')`.execute(
      db,
    );
    for (const [id, owner] of [
      ['a', 'one'],
      ['b', 'one'],
      ['c', 'two'],
    ]) {
      await sql`insert into asset (id,ownerId,type,originalPath,originalFileName,fileCreatedAt,fileModifiedAt,localDateTime,checksum,checksumAlgorithm,duplicateId)
        values (${id},${owner},${AssetType.Image},${id},'Île.jpg', now(),now(),now(),${Buffer.from(id)},'sha1','dup')`.execute(
        db,
      );
      await sql`insert into asset_exif (assetId,city,country,latitude,longitude) values (${id},'Prague','Czechia',50,14)`.execute(
        db,
      );
    }
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await db.destroy();
  });

  it('discards late CLIP results when the asset was removed during inference', async () => {
    await db.deleteFrom('asset').where('id', '=', 'a').execute();
    await search.upsert('a', faceVector(1, 0));
    expect(await search.getEmbedding('a')).toBeUndefined();
  });

  it('orders CLIP results and filters duplicate matches by owner, distance and model dimensions', async () => {
    const metadata = new DatabaseRepository(db, { setContext: vi.fn() } as never, {} as never);
    expect(await metadata.getDimensionSize('smart_search')).toBe(512);
    await search.upsert('a', faceVector(1, 0));
    await metadata.setDimensionSize(2);
    expect(await metadata.getDimensionSize('smart_search')).toBe(2);
    expect(await search.getEmbedding('a')).toBeUndefined();
    await search.upsert('a', '[0,1]');
    await search.upsert('b', '[3,4]');
    await search.upsert('c', '[3,4]');
    await expect(search.upsert('a', '[1]')).rejects.toThrow('dimension');
    await expect(search.getEmbedding('a')).resolves.toMatchObject({ embedding: '[0,1]' });
    const page = await search.searchSmartV3({ take: 1 }, { embedding: '[1,0]' }, scope);
    expect(page).toMatchObject({ items: [{ id: 'b' }], hasNextPage: true });
    const legacy = await search.searchSmart({ page: 1, size: 2 }, { embedding: '[0,1]', userIds: ['one'] });
    expect(legacy.items.map(({ id }) => id)).toEqual(['a', 'b']);
    const duplicates = new DuplicateRepository(db);
    await expect(
      duplicates.search({
        embedding: '[0,1]',
        assetId: 'a',
        maxDistance: 0.21,
        type: AssetType.Image,
        userIds: ['one'],
      }),
    ).resolves.toMatchObject([{ assetId: 'b', distance: expect.closeTo(0.2) }]);
    await expect(duplicates.getAll('one')).resolves.toMatchObject([
      { duplicateId: 'dup', assets: [{ id: 'a', tags: [], exifInfo: { city: 'Prague' } }, { id: 'b' }] },
    ]);
    await expect(duplicates.get('two', 'dup')).resolves.toMatchObject({ assets: [{ id: 'c' }] });
    await duplicates.cleanupSingletonGroups('two');
    expect(await duplicates.get('two', 'dup')).toBeUndefined();
    expect(await duplicates.getAll('one')).toHaveLength(1);
  });

  it('replaces OCR text atomically and matches diacritics and CJK bigrams in both search APIs', async () => {
    const ocr = new OcrRepository(db);
    const box = {
      assetId: 'a',
      text: 'Crème 東京駅',
      x1: 0,
      x2: 1,
      x3: 1,
      x4: 0,
      y1: 0,
      y2: 0,
      y3: 1,
      y4: 1,
      textScore: 1,
      boxScore: 1,
    };
    await ocr.upsert('a', [box], tokenizeForSearch(box.text).join(' '));
    await expect(ocr.upsert('a', [{ ...box, assetId: 'missing' }], 'wrong')).rejects.toThrow();
    await expect(ocr.getByAssetId('a')).resolves.toMatchObject([box]);
    await expect(search.searchStatistics({ ocr: 'creme', userIds: ['one'] })).resolves.toEqual({ total: 1 });
    await expect(
      search.searchStatisticsV3(
        { filter: { ocr: { matches: '東京駅' }, originalFileName: { startsWith: 'ile' } } },
        scope,
      ),
    ).resolves.toEqual({ total: 1 });
    await ocr.upsert('a', [], '');
    await expect(search.searchStatistics({ ocr: 'creme' })).resolves.toEqual({ total: 0 });
    await ocr.deleteAll();
  });

  it('searches and replaces faces, including nested person data and distance ordering', async () => {
    for (const [id, name, embedding] of [
      ['a', 'Álison', faceVector(0, 1)],
      ['b', 'Ben', faceVector(1, 0)],
      ['c', 'Cam', faceVector(0, 1)],
    ]) {
      const ownerId = id === 'c' ? 'two' : 'one';
      const { id: personGroupId } = await people.createGroup(ownerId);
      await people.refreshFaces([{ id, assetId: id, personGroupId }], [], [{ faceId: id, embedding }]);
      await people.create({ ownerId, personGroupId, faceAssetId: id, name });
    }
    await expect(people.refreshFaces([], ['a'], [{ faceId: 'b', embedding: '[1]' }])).rejects.toThrow('dimension');
    await expect(
      people.refreshFaces([], ['a'], [{ faceId: 'missing', embedding: faceVector(1, 0) }]),
    ).rejects.toThrow();
    await expect(people.getFaceForFacialRecognitionJob('a')).resolves.toMatchObject({
      faceSearch: { embedding: faceVector(0, 1) },
    });
    await expect(
      search.searchFaces({ clusterGroupId: 'first', embedding: faceVector(0, 1), numResults: 10, maxDistance: 0.5 }),
    ).resolves.toMatchObject([{ id: 'a', distance: 0 }]);
    await expect(people.getByName('one', 'alisty', {})).resolves.toMatchObject([{ name: 'Álison' }]);
    const page = await people.getAllForUser({ take: 5 }, 'one', {
      withHidden: false,
      partnerIds: [],
      closestFaceAssetId: 'b',
    });
    expect(page.items.map(({ name }) => name)).toEqual(['Ben', 'Álison']);
    const assets = await search.searchMetadataV3({ take: 5 }, { withPeople: true, filter: { id: { eq: 'a' } } }, scope);
    expect(assets.items).toMatchObject([{ faces: [{ person: { name: 'Álison' } }] }]);
    await people.refreshFaces([], ['a']);
    expect(await people.getFaceForFacialRecognitionJob('a')).toBeUndefined();
  });

  it('bulk shares, revokes and separates shared groups', async () => {
    const sharing = new PersonUserRepository(db);
    const { id: personGroupId } = await people.createGroup('one');
    await people.create({ ownerId: 'one', personGroupId, name: 'Ann' });
    await people.refreshFaces([{ assetId: 'a', personGroupId }], []);
    await sharing.createAllForOwner({ ownerId: 'one', sharedWithIds: ['two'], role: PersonUserRole.Admin });
    expect(await sharing.searchPeopleUsers('two', {})).toHaveLength(1);
    await sharing.deleteAll('one', [{ personId: personGroupId, sharedWithId: 'two' }]);
    expect(await sharing.searchPeopleUsers('two', {})).toHaveLength(0);
    await people.reassignCluster({ userId: 'one', newClusterId: 'second' });
    const [{ personGroupId: newId }] = await people.getFaces('a', { viewingUserId: 'one' });
    expect(newId).not.toBe(personGroupId);
    expect(await people.getByGroupId({ ownerId: 'one', personGroupId: newId! })).toMatchObject({ name: 'Ann' });
  });

  it('selects one asset per city and distinct EXIF suggestions', async () => {
    await expect(search.getCities(['one'], {})).resolves.toEqual(['Prague']);
    await expect(search.getAssetsByCity(['one'])).resolves.toMatchObject([{ id: 'a', exifInfo: { city: 'Prague' } }]);
  });

  it('indexes imported places, handles the antimeridian and falls back to polygons with holes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'immich-search-'));
    try {
      const files = {
        dateFile: '2026',
        admin1: 'FJ.01\tEastern',
        admin2: '',
        countryInfo: 'FJ\tFJI\t242\tFJ\tFiji',
        cities500: [
          '1',
          'Lákemba',
          '',
          'Lakeba',
          -18,
          179.95,
          'P',
          'PPL',
          'FJ',
          '',
          '01',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '2026-01-01',
        ].join('\t'),
        naturalEarthCountriesPath: JSON.stringify({
          type: 'FeatureCollection',
          features: [
            {
              properties: { ADMIN: 'Fiji', ADM0_A3: 'FJI', TYPE: 'Country' },
              geometry: {
                type: 'Polygon',
                coordinates: [
                  [
                    [0, 0],
                    [4, 0],
                    [4, 4],
                    [0, 4],
                    [0, 0],
                  ],
                  [
                    [1, 1],
                    [2, 1],
                    [2, 2],
                    [1, 2],
                    [1, 1],
                  ],
                ],
              },
            },
          ],
        }),
      };
      const geodata = Object.fromEntries(
        await Promise.all(
          Object.entries(files).map(async ([name, data]) => {
            const path = join(root, name);
            await writeFile(path, data);
            return [name, path];
          }),
        ),
      );
      const config = { getEnv: () => ({ resourcePaths: { geodata } }) };
      const logger = { log: vi.fn(), debug: vi.fn(), verboseFn: vi.fn(), setContext: vi.fn() };
      const map = new MapRepository(config as never, new SystemMetadataRepository(db), logger as never, db as never);
      await map.init();
      await map.init();
      await expect(search.searchPlaces('lakem')).resolves.toMatchObject([{ name: 'Lákemba' }]);
      await expect(search.searchPlaces('lakeba')).resolves.toMatchObject([{ name: 'Lákemba' }]);
      await expect(map.reverseGeocode({ latitude: -18, longitude: -179.96 })).resolves.toEqual({
        city: 'Lákemba',
        state: 'Eastern',
        country: 'Fiji',
      });
      await expect(map.reverseGeocode({ latitude: 3, longitude: 3 })).resolves.toEqual({
        city: null,
        state: null,
        country: 'Fiji',
      });
      await expect(map.reverseGeocode({ latitude: 1.5, longitude: 1.5 })).resolves.toEqual({
        city: null,
        state: null,
        country: null,
      });
      expect(await map.getMapMarkers('one', ['one'], [])).toHaveLength(2);
    } finally {
      await rm(root, { recursive: true });
    }
  });
});
