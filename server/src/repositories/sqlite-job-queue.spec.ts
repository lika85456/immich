import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { JobName, QueueJobStatus, QueueName } from 'src/enum.js';
import { SqliteJobQueue } from 'src/repositories/sqlite-job-queue.js';

const queue = QueueName.BackgroundTask;
const item = { name: JobName.VersionCheck, data: {} } as const;
const job = { queue, item, options: null };

describe(SqliteJobQueue.name, () => {
  let directory: string;
  let path: string;
  let producer: SqliteJobQueue;
  let worker: SqliteJobQueue;
  const onError = vi.fn();

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'immich-jobs-'));
    path = join(directory, 'jobs.sqlite');
    producer = new SqliteJobQueue(path, onError);
    worker = new SqliteJobQueue(path, onError);
    onError.mockClear();
  });

  afterEach(() => {
    producer.close();
    worker.close();
    rmSync(directory, { recursive: true });
  });

  it('opens a new database while another worker is initializing the journal', async () => {
    const file = join(directory, 'first-run.sqlite');
    const initializer = new Worker(
      `
        const { workerData, parentPort } = require('node:worker_threads');
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(workerData);
        db.exec('BEGIN; SELECT * FROM sqlite_schema');
        parentPort.postMessage('ready');
        setTimeout(() => db.close(), 150);
      `,
      { eval: true, workerData: file },
    );
    try {
      await once(initializer, 'message');
      const other = new SqliteJobQueue(file, onError);
      try {
        other.add([job]);
        expect(other.counts(queue).waiting).toBe(1);
      } finally {
        other.close();
      }
    } finally {
      await initializer.terminate();
    }
  });

  it('wakes on a separate connection, persists pause, and promotes delays without another write', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    producer.pause(queue);
    worker.start(run);
    await setTimeout(30);
    producer.add([{ ...job, options: { delay: 150, jobId: 'original' } }, job]);
    expect(worker.isPaused(queue)).toBe(true);
    expect(worker.counts(queue)).toMatchObject({ waiting: 1, delayed: 1 });
    producer.empty(queue);
    expect(worker.counts(queue)).toMatchObject({ waiting: 0, delayed: 1 });
    producer.remove(queue, 'original');
    expect(worker.counts(queue).delayed).toBe(0);
    producer.add([job]);
    await setTimeout(30);
    expect(run).not.toHaveBeenCalled();
    producer.resume(queue);
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    const now = Date.now();
    producer.add([{ ...job, options: { delay: 100 } }]);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    expect(Date.now() - now).toBeGreaterThanOrEqual(100);
    await vi.waitFor(() =>
      expect(producer.counts(queue)).toEqual({ waiting: 0, delayed: 0, active: 0, failed: 0, completed: 0 }),
    );
    expect(onError).not.toHaveBeenCalled();
  });

  it('enforces concurrency, prioritizes jobs, and recovers interrupted work on restart', async () => {
    const blocker = Promise.withResolvers<void>();
    const run = vi.fn(() => blocker.promise);
    producer.add([job, job, { ...job, item: { name: JobName.DatabaseBackup }, options: { priority: 1 } }]);
    worker.start(run);
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(run).toHaveBeenCalledWith(queue, { name: JobName.DatabaseBackup, data: {} });
    worker.setConcurrency(queue, 2);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    expect(producer.counts(queue)).toMatchObject({ waiting: 1, active: 2 });
    worker.close();
    worker = new SqliteJobQueue(path, onError);
    const replay = vi.fn().mockResolvedValue(undefined);
    worker.start(replay);
    blocker.resolve();
    await vi.waitFor(() => expect(replay).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect(producer.isActive(queue)).toBe(false));
    expect(onError).not.toHaveBeenCalled();
  });

  it('deduplicates until completion, retains failures and clears failed IDs', async () => {
    const unique = { ...job, options: { deduplication: { id: 'check' } } };
    const custom = { ...job, options: { jobId: 'custom' } };
    producer.add([unique, unique, custom, custom]);
    expect(worker.counts(queue).waiting).toBe(2);
    const error = new Error('test failure');
    worker.start((_queue, current) => {
      if (current.name === item.name) {
        return Promise.reject(error);
      }
      worker.markFailed(current);
      return Promise.resolve();
    });
    await vi.waitFor(() => expect(producer.counts(queue).failed).toBe(2));
    expect(onError).toHaveBeenCalledWith(error);
    producer.add([custom, unique, { ...job, item: { name: JobName.DatabaseBackup } }]);
    await vi.waitFor(() => expect(producer.counts(queue).failed).toBe(4));
    const failed = producer.search(queue, new Set([QueueJobStatus.Failed]));
    expect(failed).toHaveLength(4);
    expect(failed).toContainEqual({ ...item, id: 'custom', data: {}, timestamp: expect.any(Number) });
    expect(producer.clear(queue)).toEqual(expect.arrayContaining(failed.map(({ id }) => id)));
    expect(worker.counts(queue).failed).toBe(0);
  });

  it('inserts a large batch and rolls back invalid batches atomically', () => {
    const broken = { ...item, data: { force: true, extra: 1n } };
    expect(() => producer.add([job, { ...job, item: broken }])).toThrow();
    expect(worker.counts(queue).waiting).toBe(0);
    producer.add(Array.from({ length: 10_000 }, () => job));
    expect(worker.counts(queue).waiting).toBe(10_000);
    expect(worker.search(queue, new Set([QueueJobStatus.Waiting]))).toHaveLength(1001);
  });
});
