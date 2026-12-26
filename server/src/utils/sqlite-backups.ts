import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { type Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';

type Progress = (action: 'backup' | 'restore' | 'migrations' | 'rollback', progress: number) => void;

const schema = (db: DatabaseSync) =>
  JSON.stringify(
    db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name").all(),
  );

export class SqliteBackups {
  constructor(
    private readonly database: string,
    private readonly scratch: string,
    private readonly register: (db: DatabaseSync) => void,
  ) {}

  private async copy(source: string, destination: string) {
    const db = new DatabaseSync(source, { readOnly: true, timeout: 5000 });
    try {
      await backup(db, destination);
    } finally {
      db.close();
    }
  }

  private check(file: string) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const current = new DatabaseSync(this.database, { readOnly: true });
      try {
        if (schema(current) !== schema(db)) {
          throw new Error('The SQLite backup schema does not match this Immich installation.');
        }
      } finally {
        current.close();
      }

      this.register(db);
      if (
        db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok' ||
        db.prepare('PRAGMA foreign_key_check').get()
      ) {
        throw new Error('The SQLite backup failed its integrity checks.');
      }
      if (!db.prepare('SELECT 1 FROM user WHERE isAdmin AND deletedAt IS NULL LIMIT 1').get()) {
        throw new Error('The SQLite backup contains no active administrator.');
      }
    } finally {
      db.close();
    }
  }

  async create(output: () => Writable, signal?: AbortSignal) {
    const dir = await mkdtemp(join(this.scratch, '.backup-'));
    try {
      const snapshot = join(dir, 'snapshot.sqlite');
      signal?.throwIfAborted();
      await this.copy(this.database, snapshot);
      await pipeline(createReadStream(snapshot), createGzip(), output(), { signal });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async restore(
    input: Readable,
    saveRestorePoint: () => Promise<string>,
    checkHealth: () => Promise<void>,
    progress?: Progress,
  ) {
    const dir = await mkdtemp(join(this.scratch, '.restore-'));
    try {
      const incoming = join(dir, 'incoming.sqlite');
      const previous = join(dir, 'previous.sqlite');
      await pipeline(input, createGunzip(), createWriteStream(incoming, { flags: 'wx', mode: 0o600 }));
      this.check(incoming);
      progress?.('backup', 0.05);
      await this.copy(this.database, previous);
      await saveRestorePoint();
      progress?.('restore', 0.5);
      await this.copy(incoming, this.database);
      try {
        progress?.('migrations', 0.9);
        await checkHealth();
      } catch (error) {
        progress?.('rollback', 0);
        await this.copy(previous, this.database);
        throw error;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
