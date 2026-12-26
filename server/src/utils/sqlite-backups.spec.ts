import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { SqliteBackups } from 'src/utils/sqlite-backups.js';

describe(SqliteBackups.name, () => {
  let directory: string;
  let backup: string;
  let db: DatabaseSync;
  let backups: SqliteBackups;
  const save = vi.fn(() => Promise.resolve('saved'));
  const health = vi.fn(async () => {});

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'immich-backup-'));
    const path = join(directory, 'database');
    backup = join(directory, 'backup.sqlite.gz');
    db = new DatabaseSync(path);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE user(name TEXT, isAdmin INTEGER, deletedAt TEXT);
      INSERT INTO user VALUES ('before', 1, NULL);
    `);
    backups = new SqliteBackups(path, directory, () => {});
    await backups.create(() => createWriteStream(backup));
    db.exec("UPDATE user SET name = 'after'");
  });

  afterEach(async () => {
    db.close();
    await rm(directory, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  const name = () => db.prepare('SELECT name FROM user').get()?.name;

  it('restores a WAL snapshot to the live database and removes staging files', async () => {
    await backups.restore(createReadStream(backup), save, health);
    expect(name()).toBe('before');
    expect(save).toHaveBeenCalledOnce();
    expect(health).toHaveBeenCalledOnce();
    const files = await readdir(directory);
    expect(files.filter((file) => file.startsWith('.'))).toEqual([]);
  });

  it('rolls back after a failed health check', async () => {
    health.mockRejectedValueOnce(new Error('health check failed'));
    await expect(backups.restore(createReadStream(backup), save, health)).rejects.toThrow('health check failed');
    expect(name()).toBe('after');
  });

  it('rejects invalid gzip inputs before touching the database', async () => {
    await expect(backups.restore(Readable.from(['not compressed']), save, health)).rejects.toThrow();
    expect(name()).toBe('after');
    expect(save).not.toHaveBeenCalled();
  });

  it('rejects backups without an administrator', async () => {
    db.exec('UPDATE user SET isAdmin = 0');
    await backups.create(() => createWriteStream(backup));
    db.exec('UPDATE user SET isAdmin = 1');
    await expect(backups.restore(createReadStream(backup), save, health)).rejects.toThrow('administrator');
    expect(save).not.toHaveBeenCalled();
  });

  it('rejects incompatible database schemas', async () => {
    db.exec('CREATE TABLE other(id INTEGER)');
    await expect(backups.restore(createReadStream(backup), save, health)).rejects.toThrow('schema');
    expect(name()).toBe('after');
    expect(save).not.toHaveBeenCalled();
  });
});
