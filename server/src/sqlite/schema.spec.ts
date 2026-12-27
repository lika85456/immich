import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { v7 } from 'uuid';
import { columnTypes, initializeSchema } from './schema.js';

describe('SQLite schema', () => {
  let db: DatabaseSync;
  const one = (query: string) => db.prepare(query).get();
  const count = (table: string) => one(`SELECT count(*) AS n FROM "${table}"`)!.n;
  const asset = (id = 'a', owner = 'u1', library: string | null = null) =>
    db
      .prepare(
        `INSERT INTO asset
      (id, ownerId, libraryId, type, originalPath, fileCreatedAt, fileModifiedAt, localDateTime,
       checksum, checksumAlgorithm, originalFileName)
      VALUES (?, ?, ?, 'IMAGE', 'path', now(), now(), now(), x'002aff', 'sha1', 'photo.jpg')`,
      )
      .run(id, owner, library);

  beforeEach(() => {
    db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
    db.function('gen_random_uuid', () => randomUUID());
    db.function('immich_uuid_v7', () => v7());
    let clock = Date.UTC(2026, 0, 1);
    db.function('now', () => new Date(clock++).toISOString());
    initializeSchema(db);
    db.exec(`
      INSERT INTO cluster_group (id) VALUES ('g');
      INSERT INTO user (id, email, clusterGroupId) VALUES ('u1', 'one@example.org', 'g'), ('u2', 'two@example.org', 'g');
    `);
  });

  it('upgrades existing libraries without losing album links or changing the backup schema', () => {
    const schema = () =>
      db.prepare("SELECT name, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name").all();
    const expected = schema();
    asset();
    db.exec(`
      INSERT INTO album (id) VALUES ('photos');
      INSERT INTO album_asset (albumId, assetId) VALUES ('photos', 'a');
      DROP TABLE asset_upload;
      ALTER TABLE album DROP COLUMN isPinned;
      ALTER TABLE asset_video DROP COLUMN timeBaseNum;
      ALTER TABLE asset_video DROP COLUMN isFragmented;
      ALTER TABLE auth_challenge DROP COLUMN codeChallenge;
      ALTER TABLE session_sync_checkpoint DROP COLUMN isPendingReset;
      DROP INDEX asset_libraryId_originalPath_idx;
      CREATE INDEX asset_originalPath_libraryId_idx ON asset (originalPath, libraryId);
      PRAGMA user_version = 1;
    `);
    initializeSchema(db);
    expect(schema()).toEqual(expected);
    expect(one("SELECT value FROM system_metadata WHERE key = 'setup'")).toEqual({ value: '{"isComplete":true}' });
    expect(one('SELECT id, isPinned FROM album')).toEqual({ id: 'photos', isPinned: 0 });
    expect(one('SELECT albumId, assetId FROM album_asset')).toEqual({ albumId: 'photos', assetId: 'a' });
    expect(one('PRAGMA foreign_keys')).toEqual({ foreign_keys: 1 });
  });

  afterEach(() => {
    try {
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(one('PRAGMA integrity_check')).toEqual({ integrity_check: 'ok' });
    } finally {
      db.close();
    }
  });

  it('initializes once and exposes metadata for every column', () => {
    initializeSchema(db);
    expect(count('user')).toBe(2);
    expect(one('PRAGMA user_version')).toEqual({ user_version: 2 });
    expect(one('PRAGMA foreign_keys')).toEqual({ foreign_keys: 1 });
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all();
    expect(tables.map(({ name }) => name)).toEqual(Object.keys(columnTypes).sort());
    expect(tables).toHaveLength(72);
    for (const [table, columns] of Object.entries(columnTypes)) {
      const actual = db.prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid').all(table);
      expect(
        actual.map(({ name }) => name),
        table,
      ).toEqual(Object.keys(columns));
    }
    expect(columnTypes.asset).toMatchObject({
      checksum: 'buffer',
      isEdited: 'boolean',
      createdAt: 'date',
      width: 'number',
    });
    expect(columnTypes.asset_keyframe.pts).toBe('array');
    expect(columnTypes.smart_search.embedding).toBe('vector');
    expect(columnTypes.system_metadata.value).toBe('json');
  });

  it('rolls back a failed migration and rejects a newer database', () => {
    const other = new DatabaseSync(':memory:');
    try {
      other.exec('CREATE TABLE asset (id TEXT)');
      expect(() => initializeSchema(other)).toThrow(/already exists/);
      expect(other.prepare('PRAGMA user_version').get()).toEqual({ user_version: 0 });
      expect(other.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()).toEqual([{ name: 'asset' }]);
      other.exec('PRAGMA user_version = 3');
      expect(() => initializeSchema(other)).toThrow(/Unsupported/);
      expect(other.isTransaction).toBe(false);
      expect(other.prepare('PRAGMA user_version').get()).toEqual({ user_version: 3 });
    } finally {
      other.close();
    }
  });

  it('generates UUIDs, ISO timestamps and a new sync cursor even on a no-op update', () => {
    db.exec('INSERT INTO album DEFAULT VALUES');
    const before = one('SELECT * FROM album')!;
    expect(before.id).toMatch(/^[\da-f-]{14}4[\da-f-]{21}$/);
    expect(before.updateId).toMatch(/^[\da-f-]{14}7[\da-f-]{21}$/);
    expect(before.createdAt).toMatch(/^2026-01-01T.*Z$/);
    db.exec('UPDATE album SET albumName = albumName');
    const after = one('SELECT * FROM album')!;
    expect(after.createdAt).toEqual(before.createdAt);
    expect(Date.parse(String(after.updatedAt))).toBeGreaterThan(Date.parse(String(before.updatedAt)));
    expect(after.updateId).not.toEqual(before.updateId);
  });

  it('scopes checksum uniqueness by owner and library and preserves blobs, JSON and arrays', () => {
    asset();
    expect(() => asset('duplicate')).toThrow(/UNIQUE/);
    expect(() => asset('missing', 'nobody')).toThrow(/FOREIGN KEY/);
    asset('b', 'u2');
    db.exec(`INSERT INTO library (id, name, ownerId, importPaths, exclusionPatterns)
      VALUES ('l', 'test', 'u1', '["/photos"]', '[]')`);
    asset('c', 'u1', 'l');
    expect(() => asset('another', 'u1', 'l')).toThrow(/UNIQUE/);
    expect(one('SELECT hex(checksum) AS checksum FROM asset')).toEqual({ checksum: '002AFF' });
    db.exec(`
      INSERT INTO asset_exif (assetId, tags) VALUES ('a', '["blue"]');
      INSERT INTO smart_search (assetId, embedding) VALUES ('a', '[0.5,-1]');
      INSERT INTO system_metadata (key, value) VALUES ('example', '{"a": 1}');
    `);
    expect(() => db.exec("UPDATE asset_exif SET tags = '{}'")).toThrow(/CHECK/);
    expect(() => db.exec("UPDATE smart_search SET embedding = 'invalid'")).toThrow();
    expect(() => db.exec('UPDATE asset SET isFavorite = 3')).toThrow(/CHECK/);
    expect(() => db.exec("UPDATE asset SET visibility = 'unknown'")).toThrow(/CHECK/);
  });

  it('mirrors asset visibility to faces without changing face sync cursors', () => {
    asset();
    db.exec(`
      UPDATE asset SET visibility = 'archive';
      INSERT INTO asset_face (id, assetId) VALUES ('face', 'a');
    `);
    const face = one('SELECT * FROM asset_face')!;
    expect(face).toMatchObject({ ownerId: 'u1', assetVisibility: 'archive', assetDeletedAt: null });
    db.exec("UPDATE asset SET visibility = 'hidden', ownerId = 'u2', deletedAt = now()");
    expect(one('SELECT * FROM asset_face')).toMatchObject({
      ownerId: 'u2',
      assetVisibility: 'hidden',
      assetDeletedAt: one('SELECT deletedAt FROM asset')!.deletedAt,
      updatedAt: face.updatedAt,
      updateId: face.updateId,
    });
    db.exec('UPDATE asset_face SET isVisible = 0');
    expect(one('SELECT updateId FROM asset_face')!.updateId).not.toEqual(face.updateId);
    db.exec('DELETE FROM asset_face');
    expect(one('SELECT * FROM asset_face_audit')).toMatchObject({ assetFaceId: 'face', assetId: 'a' });
  });

  it('clears the edit flag only after the last edit and audits each deletion', () => {
    asset();
    db.exec(`INSERT INTO asset_edit (id, assetId, action, parameters, sequence)
      VALUES ('first', 'a', 'crop', '{}', 0), ('second', 'a', 'rotate', '{}', 1)`);
    expect(one('SELECT isEdited FROM asset')!.isEdited).toBe(1);
    db.exec("DELETE FROM asset_edit WHERE id = 'first'");
    expect(one('SELECT isEdited FROM asset')!.isEdited).toBe(1);
    db.exec('DELETE FROM asset_edit');
    expect(one('SELECT isEdited FROM asset')!.isEdited).toBe(0);
    expect(count('asset_edit_audit')).toBe(2);
  });

  it('distinguishes direct deletes from cascading asset deletes and retains membership tombstones', () => {
    asset();
    db.exec(`
      INSERT INTO album (id, albumThumbnailAssetId) VALUES ('album', 'a');
      INSERT INTO album_asset (albumId, assetId) VALUES ('album', 'a');
      INSERT INTO memory (id, ownerId, type, data, memoryAt) VALUES ('m', 'u1', 'on_this_day', '{}', now());
      INSERT INTO memory_asset (memoriesId, assetId) VALUES ('m', 'a');
      INSERT INTO asset_face (assetId) VALUES ('a');
      INSERT INTO asset_metadata (assetId, key, value) VALUES ('a', 'first', '{}'), ('a', 'second', '{}');
      DELETE FROM asset_metadata WHERE key = 'first';
      DELETE FROM asset;
    `);
    expect(one('SELECT * FROM asset_audit')).toMatchObject({
      assetId: 'a',
      ownerId: 'u1',
      deletedAt: expect.any(String),
    });
    expect(count('asset_face_audit')).toBe(0);
    expect(count('asset_metadata_audit')).toBe(1);
    expect(one('SELECT key FROM asset_metadata_audit')).toEqual({ key: 'first' });
    expect(one('SELECT albumThumbnailAssetId FROM album')).toEqual({ albumThumbnailAssetId: null });
    expect(one('SELECT * FROM album_asset_audit')).toMatchObject({ assetId: 'a', albumId: 'album' });
    expect(one('SELECT * FROM memory_asset_audit')).toMatchObject({ assetId: 'a', memoryId: 'm' });
    db.exec('DELETE FROM memory; DELETE FROM album');
    expect(count('memory_asset_audit')).toBe(0);
    expect(count('album_asset_audit')).toBe(0);
    expect(one('SELECT * FROM memory_audit')).toMatchObject({ memoryId: 'm', userId: 'u1' });
  });

  it('enforces album ownership, updates shares, and removes an album when its owner leaves', () => {
    db.exec("INSERT INTO album (id) VALUES ('album')");
    const cursor = one('SELECT updateId FROM album')!.updateId;
    db.exec("INSERT INTO album_user (albumId, userId, role) VALUES ('album', 'u1', 'owner')");
    expect(one('SELECT updateId FROM album')!.updateId).toBe(cursor);
    expect(() => db.exec("INSERT INTO album_user (albumId, userId, role) VALUES ('album', 'u2', 'owner')")).toThrow(
      /UNIQUE/,
    );
    db.exec("INSERT INTO album_user (albumId, userId) VALUES ('album', 'u2')");
    expect(one('SELECT updateId FROM album')!.updateId).not.toBe(cursor);
    db.exec("DELETE FROM album_user WHERE userId = 'u1'");
    expect(count('album')).toBe(0);
    expect(count('album_audit')).toBe(2);
    expect(count('album_user_audit')).toBe(1);
    expect(one('SELECT userId FROM album_user_audit')).toEqual({ userId: 'u1' });
  });

  it('limits likes to one per member and removes activity with the album membership', () => {
    asset();
    db.exec("INSERT INTO album (id) VALUES ('album')");
    const like = "INSERT INTO activity (albumId, userId, assetId, isLiked) VALUES ('album', 'u1', 'a', 1)";
    expect(() => db.exec(like)).toThrow(/FOREIGN KEY/);
    db.exec("INSERT INTO album_asset (albumId, assetId) VALUES ('album', 'a')");
    db.exec(like);
    expect(() => db.exec(like)).toThrow(/UNIQUE/);
    expect(() => db.exec("UPDATE activity SET comment = 'also a comment'")).toThrow(/CHECK/);
    db.exec('DELETE FROM album_asset');
    expect(count('activity')).toBe(0);
    expect(count('album_asset_audit')).toBe(1);
  });

  it('audits OCR removal and clears stack references before deleting the primary asset', () => {
    asset();
    db.exec(`
      INSERT INTO stack (id, primaryAssetId, ownerId) VALUES ('stack', 'a', 'u1');
      UPDATE asset SET stackId = 'stack';
      INSERT INTO asset_ocr (assetId, x1, y1, x2, y2, x3, y3, x4, y4, boxScore, textScore, text)
        VALUES ('a', 0, 0, 1, 0, 1, 1, 0, 1, 0.9, 0.8, 'sample');
    `);
    expect(() => db.exec('DELETE FROM asset')).toThrow(/FOREIGN KEY/);
    db.exec('DELETE FROM asset_ocr; DELETE FROM stack');
    expect(one('SELECT stackId FROM asset')).toEqual({ stackId: null });
    expect(one('SELECT * FROM stack_audit')).toMatchObject({ stackId: 'stack', userId: 'u1' });
    expect(one('SELECT * FROM asset_ocr_audit')).toMatchObject({ assetId: 'a' });
    db.exec('DELETE FROM asset');
    expect(count('asset_audit')).toBe(1);
  });

  it('copies shared person details without overwriting local customizations and cleans up shares', () => {
    db.exec(`
      INSERT INTO person_group (id, clusterGroupId) VALUES ('pg', 'g');
      INSERT INTO person (ownerId, personGroupId, name, birthDate) VALUES ('u1', 'pg', 'Alice', '1999-12-31');
      INSERT INTO person (ownerId, personGroupId, name) VALUES ('u2', 'pg', 'Custom');
      INSERT INTO person_user (personGroupId, sharedById, sharedWithId, role) VALUES ('pg', 'u1', 'u2', 'read');
    `);
    expect(one("SELECT * FROM person WHERE ownerId = 'u2'")).toMatchObject({ name: 'Custom', birthDate: '1999-12-31' });
    expect(() => db.exec("UPDATE person SET birthDate = '2999-01-01'")).toThrow(/CHECK/);
    expect(() => db.exec("UPDATE person_user SET sharedWithId = 'u1'")).toThrow(/CHECK/);
    db.exec("DELETE FROM person WHERE ownerId = 'u2'");
    expect(count('person_user')).toBe(0);
    expect(count('person_audit')).toBe(1);
    db.exec('DELETE FROM person_group');
    expect(count('person_audit')).toBe(2);
    expect(count('person_group_audit')).toBe(1);
  });

  it('audits user metadata and partner revocation only on direct deletes', () => {
    asset();
    db.exec(`
      INSERT INTO partner (sharedById, sharedWithId) VALUES ('u1', 'u2'), ('u2', 'u1');
      INSERT INTO user_metadata (userId, key, value) VALUES ('u1', 'first', '{}'), ('u1', 'second', '{}');
      DELETE FROM partner WHERE sharedById = 'u1';
      DELETE FROM user_metadata WHERE key = 'first';
      DELETE FROM user WHERE id = 'u1';
    `);
    expect(count('partner_audit')).toBe(1);
    expect(count('user_metadata_audit')).toBe(1);
    expect(count('asset_audit')).toBe(0);
    expect(one('SELECT * FROM user_audit')).toMatchObject({ userId: 'u1' });
  });
});
