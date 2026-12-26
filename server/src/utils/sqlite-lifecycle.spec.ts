import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteLocks, clearPendingJobs } from 'src/utils/sqlite-lifecycle.js';

describe(SqliteLocks.name, () => {
  let directory: string;
  let api: SqliteLocks;
  let worker: SqliteLocks;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'immich-locks-'));
    const path = join(directory, 'database');
    api = new SqliteLocks(path);
    worker = new SqliteLocks(path);
  });

  afterEach(async () => {
    api.close();
    worker.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('elects a single owner for each independent service', () => {
    expect(api.tryAcquire(42)).toBe(true);
    expect(api.tryAcquire(42)).toBe(false);
    expect(worker.tryAcquire(42)).toBe(false);
    expect(worker.tryAcquire(43)).toBe(true);
    api.close();
    expect(worker.tryAcquire(42)).toBe(true);
  });

  it('discards jobs that would run against a restored database while preserving the failure history', () => {
    const path = join(directory, 'jobs.sqlite');
    const jobs = new DatabaseSync(path);
    try {
      jobs.exec(
        "CREATE TABLE jobs (status TEXT); INSERT INTO jobs VALUES ('active'), ('waiting'), ('delayed'), ('failed')",
      );
      clearPendingJobs(path);
      expect(jobs.prepare('SELECT * FROM jobs').all()).toEqual([{ status: 'failed' }]);
    } finally {
      jobs.close();
    }
  });

  it('serializes competing workers and releases locks when the holder fails', async () => {
    const order: number[] = [];
    let second: Promise<number> | undefined;
    const first = api.run(100, () => {
      second = worker.run(100, () => {
        order.push(2);
        return Promise.resolve(order.length);
      });
      order.push(1);
      return Promise.reject(new Error('test failure'));
    });
    await expect(first).rejects.toThrow('test failure');
    await expect(second).resolves.toBe(2);
    expect(order).toEqual([1, 2]);
    expect(api.tryAcquire(100)).toBe(true);
  });
});
