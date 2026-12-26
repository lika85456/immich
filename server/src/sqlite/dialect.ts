import {
  SqliteAdapter,
  SqliteDialect,
  SqliteDriver,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type SqliteDatabase,
} from 'kysely';
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite';
import { ImmichSqliteCompiler } from 'src/sqlite/compiler.js';
import { registerFunctions } from 'src/sqlite/functions.js';
import { columnTypes, initializeSchema } from 'src/sqlite/schema.js';
import { sqlitePath } from 'src/utils/sqlite-lifecycle.js';

function parameter(value: unknown): SQLInputValue {
  if (value === undefined || value === null) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'boolean') {
    return Number(value);
  }
  if (
    typeof value === 'string' ||
    typeof value === 'bigint' ||
    typeof value === 'number' ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  return JSON.stringify(value);
}

function translate(statement: string) {
  return statement
    .replaceAll(/\bselect +(?=from |where |limit |\))/gi, 'select 1 ')
    .replace(/^begin$/i, 'begin immediate')
    .replaceAll(/\bilike\b/gi, 'like')
    .replaceAll(/\s+at time zone 'UTC'(?:::text)?/gi, '')
    .replaceAll(
      /\bnow\(\) - interval '(\d+) (days?|milliseconds?)'/gi,
      (_, n, unit) =>
        `strftime('%Y-%m-%dT%H:%M:%fZ','now','-${unit.startsWith('millisecond') ? Number(n) / 1000 : n} ${unit.startsWith('millisecond') ? 'seconds' : 'days'}')`,
    )
    .replaceAll(
      /::(?:uuid|text|integer|int|numeric|bigint|real|boolean|jsonb?|timestamp(?:tz)?|date|[a-z_]+_enum)(?:\[\])?/gi,
      '',
    )
    .replaceAll(/= any\(\?\)/gi, 'in (select value from json_each(?))')
    .replace(/\s+for (?:no key )?update(?: skip locked)?$/i, '');
}

function open(path: string, readOnly = false): SqliteDatabase {
  const db = new DatabaseSync(path, { timeout: 10_000, readOnly });
  try {
    if (!readOnly) {
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY');
    }
    registerFunctions(db);
    if (!readOnly) {
      initializeSchema(db);
    }
  } catch (error) {
    db.close();
    throw error;
  }

  return {
    close: () => db.close(),
    prepare(sql) {
      const query = translate(sql);
      const statement = db.prepare(query);
      const columns = statement.columns().map(({ name, column, table }) => ({
        name,
        type: table && column ? columnTypes[table]?.[column] : undefined,
      }));
      const row = (record: Record<string, SQLOutputValue>) => {
        const result: Record<string, unknown> = {};
        for (const { name, type } of columns) {
          const value = record[name];
          if (value === null) {
            result[name] = null;
          } else if (value instanceof Uint8Array) {
            result[name] = Buffer.from(value);
          } else if (type === 'boolean') {
            result[name] = Boolean(value);
          } else if (type === 'date' || ['startDate', 'endDate', 'lastModifiedAssetTimestamp'].includes(name)) {
            result[name] = new Date(String(value));
          } else if (
            typeof value === 'string' &&
            (type === 'json' ||
              type === 'array' ||
              (!type &&
                (value.startsWith('{') || value.startsWith('[')) &&
                name !== 'timelineJson' &&
                /json_(?:object|group_array)\(/i.test(query)))
          ) {
            result[name] = JSON.parse(value);
          } else {
            result[name] = value;
          }
        }
        return result;
      };
      return {
        reader: columns.length > 0,
        all: (values) => statement.all(...values.map((value) => parameter(value))).map((record) => row(record)),
        run: (values) => statement.run(...values.map((value) => parameter(value))),
        *iterate(values) {
          for (const record of statement.iterate(...values.map((value) => parameter(value)))) {
            yield row(record);
          }
        },
      };
    },
  };
}

class SnapshotAdapter extends SqliteAdapter {
  override get supportsMultipleConnections() {
    return true;
  }
}

function snapshotDriver(path: string): Driver {
  const writer = new SqliteDriver({ database: () => Promise.resolve(open(path)) });
  let queue = Promise.resolve();
  const held = new Map<DatabaseConnection, () => void>();
  return {
    init: () => writer.init(),
    async acquireConnection() {
      const current = await writer.acquireConnection();
      let acquired: Promise<void> | undefined;
      const connection: DatabaseConnection = {
        async executeQuery<R>(query: CompiledQuery) {
          if (!acquired) {
            const { promise, resolve } = Promise.withResolvers<void>();
            acquired = queue;
            queue = promise;
            held.set(connection, resolve);
          }
          await acquired;
          return current.executeQuery<R>(query);
        },
        async *streamQuery<R>(query: CompiledQuery, size: number) {
          if (acquired) {
            await acquired;
            yield* current.streamQuery<R>(query, size);
            return;
          }
          const reader = new SqliteDriver({ database: () => Promise.resolve(open(path, true)) });
          await reader.init();
          try {
            const snapshot = await reader.acquireConnection();
            yield* snapshot.streamQuery<R>(query, size);
          } finally {
            await reader.destroy();
          }
        },
      };
      return connection;
    },
    releaseConnection(connection) {
      held.get(connection)?.();
      held.delete(connection);
      return Promise.resolve();
    },
    beginTransaction: (connection) => writer.beginTransaction(connection),
    commitTransaction: (connection) => writer.commitTransaction(connection),
    rollbackTransaction: (connection) => writer.rollbackTransaction(connection),
    savepoint: (...args) => writer.savepoint(...args),
    releaseSavepoint: (...args) => writer.releaseSavepoint(...args),
    rollbackToSavepoint: (...args) => writer.rollbackToSavepoint(...args),
    destroy: () => writer.destroy(),
  };
}

export class ImmichSqliteDialect extends SqliteDialect {
  constructor(private readonly path = sqlitePath) {
    super({ database: () => Promise.resolve(open(path)) });
  }

  override createAdapter() {
    return this.path === ':memory:' ? super.createAdapter() : new SnapshotAdapter();
  }

  override createDriver() {
    return this.path === ':memory:' ? super.createDriver() : snapshotDriver(this.path);
  }

  override createQueryCompiler() {
    return new ImmichSqliteCompiler();
  }
}
