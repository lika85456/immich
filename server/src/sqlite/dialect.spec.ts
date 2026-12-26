import { Kysely, sql } from 'kysely';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DB } from 'src/schema/index.js';
import { ImmichSqliteDialect } from 'src/sqlite/dialect.js';

describe('SQLite file-backed driver', () => {
  let db: Kysely<DB>;
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'immich-dialect-'));
    db = new Kysely<DB>({ dialect: new ImmichSqliteDialect(join(directory, 'metadata.sqlite')) });
    await db
      .insertInto('cluster_group')
      .values([
        { id: 'a', name: 'first' },
        { id: 'b', name: 'second' },
      ])
      .execute();
  });

  afterEach(async () => {
    await db.destroy();
    await rm(directory, { recursive: true, force: true });
  });

  it('lets a job issue more queries while iterating a stable WAL snapshot', async () => {
    const seen = [];
    for await (const row of db.selectFrom('cluster_group').selectAll().orderBy('id').stream()) {
      seen.push(row.name);
      await db.updateTable('cluster_group').set({ name: 'later' }).where('id', '=', 'b').execute();
      const current = await db
        .selectFrom('cluster_group')
        .select('name')
        .where('id', '=', 'b')
        .executeTakeFirstOrThrow();
      expect(current.name).toBe('later');
    }
    expect(seen).toEqual(['first', 'second']);
  });

  it('isolates overlapping calls and releases the writer on rollback', async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const failed = db.transaction().execute(async (tx) => {
      await tx.deleteFrom('cluster_group').execute();
      started.resolve();
      await finish.promise;
      throw new Error('roll back');
    });
    await started.promise;
    const pending = db.selectFrom('cluster_group').select('id').execute();
    await new Promise((resolve) => setImmediate(resolve));
    finish.resolve();
    await expect(failed).rejects.toThrow('roll back');
    expect(await pending).toHaveLength(2);
  });

  it('returns the saved sync cursor and preserves arbitrary text in computed columns', async () => {
    const query = db.selectFrom('cluster_group').selectAll().where('id', '=', 'a');
    const before = await query.executeTakeFirstOrThrow();
    const row = await db
      .updateTable('cluster_group')
      .set({ name: '[draft' })
      .where('id', '=', 'a')
      .returningAll()
      .executeTakeFirstOrThrow();
    expect(row.updateId).not.toEqual(before.updateId);
    expect(row.updatedAt).toBeInstanceOf(Date);
    expect(row).toEqual(await query.executeTakeFirstOrThrow());
    const computed = await query.select(sql<string>`upper(name)`.as('label')).executeTakeFirstOrThrow();
    expect(computed.label).toBe('[DRAFT');
  });
});
