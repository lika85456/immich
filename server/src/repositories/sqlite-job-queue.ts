import type { JobsOptions } from 'bullmq';
import { mkdirSync, watch, type FSWatcher } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync, SQLTagStore } from 'node:sqlite';
import type { QueueJobResponseDto } from 'src/dtos/queue.dto.js';
import { JobName, QueueJobStatus, QueueName } from 'src/enum.js';
import type { JobCounts, JobItem } from 'src/types.js';

type PendingJob = { queue: QueueName; item: JobItem; options: JobsOptions | null };
type Processor = (queue: QueueName, item: JobItem) => Promise<void>;

export class SqliteJobQueue {
  private readonly sql: SQLTagStore;
  private readonly limits = new Map<QueueName, number>();
  private readonly failed = new WeakSet<JobItem>();
  private readonly finished = new Map<number, boolean>();
  private watcher?: FSWatcher;
  private timer?: NodeJS.Timeout;
  private scheduled?: NodeJS.Immediate;
  private processor?: Processor;

  constructor(
    private readonly path: string,
    private readonly onError: (error: unknown) => void,
  ) {
    mkdirSync(dirname(path), { recursive: true });
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(path, { timeout: 5000 });
    try {
      this.initialize(db);
      this.sql = db.createTagStore();
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private initialize(db: DatabaseSync) {
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        db.exec('PRAGMA journal_mode = WAL');
        break;
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5 || Date.now() >= deadline) {
          throw error;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }

    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS paused (queue TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        queue TEXT NOT NULL,
        name TEXT NOT NULL,
        data TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        status TEXT NOT NULL,
        due INTEGER,
        priority INTEGER NOT NULL,
        job_id TEXT,
        dedup TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS job_id ON jobs(queue, job_id) WHERE job_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS dedup ON jobs(queue, dedup) WHERE dedup IS NOT NULL AND status != 'failed';
      CREATE INDEX IF NOT EXISTS ready ON jobs(queue, status, priority DESC, id);
      CREATE INDEX IF NOT EXISTS delayed ON jobs(due) WHERE status = 'delayed';
      COMMIT;
    `);
  }

  private transaction<T>(fn: () => T) {
    const { db } = this.sql;
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) {
        db.exec('ROLLBACK');
      }
      throw error;
    }
  }

  add(jobs: PendingJob[]) {
    const now = Date.now();
    this.transaction(() => {
      for (const { queue, item, options } of jobs) {
        const delay = options?.delay ?? 0;
        void this.sql.run`
          INSERT INTO jobs (queue, name, data, timestamp, status, due, priority, job_id, dedup)
          VALUES (${queue}, ${item.name}, ${JSON.stringify(item.data ?? {})}, ${now},
            ${delay > 0 ? 'delayed' : 'waiting'}, ${delay > 0 ? now + delay : null},
            ${options?.priority ?? 0}, ${options?.jobId ?? null}, ${options?.deduplication?.id ?? null})
          ON CONFLICT DO NOTHING
        `;
      }
    });
    this.wake();
  }

  isPaused(queue: QueueName) {
    return !!this.sql.get`SELECT 1 FROM paused WHERE queue = ${queue}`;
  }

  pause(queue: QueueName) {
    void this.sql.run`INSERT INTO paused VALUES (${queue}) ON CONFLICT DO NOTHING`;
  }

  resume(queue: QueueName) {
    void this.sql.run`DELETE FROM paused WHERE queue = ${queue}`;
    this.wake();
  }

  empty(queue: QueueName) {
    void this.sql.run`DELETE FROM jobs WHERE queue = ${queue} AND status = 'waiting'`;
  }

  clear(queue: QueueName) {
    return this.sql.all`
      DELETE FROM jobs WHERE id IN (SELECT id FROM jobs WHERE queue = ${queue} AND status = 'failed' LIMIT 1000)
      RETURNING coalesce(job_id, id) AS id
    `.map(({ id }) => String(id));
  }

  remove(queue: QueueName, jobId: string) {
    void this.sql.run`DELETE FROM jobs WHERE queue = ${queue} AND job_id = ${jobId} AND status != 'active'`;
  }

  isActive(queue: QueueName) {
    return !!this.sql.get`SELECT 1 FROM jobs WHERE queue = ${queue} AND status = 'active' LIMIT 1`;
  }

  counts(queue: QueueName): JobCounts {
    const counts = { active: 0, completed: 0, failed: 0, delayed: 0, waiting: 0 };
    for (const row of this.sql.all`SELECT status, count(*) AS n FROM jobs WHERE queue = ${queue} GROUP BY status`) {
      counts[row.status as keyof JobCounts] = Number(row.n);
    }
    return counts;
  }

  search(queue: QueueName, statuses: Set<QueueJobStatus>): QueueJobResponseDto[] {
    return this.sql.all`
      SELECT coalesce(job_id, id) AS id, name, data, timestamp FROM jobs
      WHERE queue = ${queue} AND status IN (SELECT value FROM json_each(${JSON.stringify([...statuses])}))
      ORDER BY id DESC LIMIT 1001
    `.map(({ id, name, data, timestamp }) => ({
      id: String(id),
      name: name as JobName,
      data: JSON.parse(String(data)),
      timestamp: Number(timestamp),
    }));
  }

  start(processor: Processor) {
    this.processor = processor;
    void this.sql.run`UPDATE jobs SET status = 'waiting' WHERE status = 'active'`;
    this.watcher = watch(`${this.path}-wal`, () => this.wake());
    this.watcher.on('error', this.onError);
    this.wake();
  }

  setConcurrency(queue: QueueName, limit: number) {
    this.limits.set(queue, limit);
    this.wake();
  }

  markFailed(job: JobItem) {
    this.failed.add(job);
  }

  close() {
    this.processor = undefined;
    this.watcher?.close();
    clearImmediate(this.scheduled);
    clearTimeout(this.timer);
    this.sql.db.close();
  }

  private wake() {
    if (this.processor && !this.scheduled) {
      this.scheduled = setImmediate(() => this.dispatch());
    }
  }

  private dispatch() {
    this.scheduled = undefined;
    clearTimeout(this.timer);
    const processor = this.processor;
    if (!processor) {
      return;
    }

    let delay = 15_000;
    try {
      const batch = this.transaction(() => {
        for (const [id, failed] of this.finished) {
          if (failed) {
            void this.sql.run`UPDATE jobs SET status = 'failed' WHERE id = ${id}`;
          } else {
            void this.sql.run`DELETE FROM jobs WHERE id = ${id}`;
          }
        }

        const now = Date.now();
        void this.sql.run`UPDATE jobs SET status = 'waiting', due = NULL WHERE status = 'delayed' AND due <= ${now}`;
        const next = this.sql.get`SELECT min(due) AS due FROM jobs WHERE status = 'delayed'`;
        if (next?.due) {
          delay = Math.min(delay, Number(next.due) - now);
        }

        const claimed = [];
        for (const queue of Object.values(QueueName)) {
          if (this.isPaused(queue)) {
            continue;
          }
          const limit = this.limits.get(queue) ?? 1;
          const ready = this.sql.all`
            SELECT id, name, data FROM jobs WHERE queue = ${queue} AND status = 'waiting'
            ORDER BY priority DESC, id
            LIMIT max(0, ${limit} - (SELECT count(*) FROM jobs WHERE queue = ${queue} AND status = 'active'))
          `;
          for (const { id, name, data } of ready) {
            void this.sql.run`UPDATE jobs SET status = 'active' WHERE id = ${id}`;
            claimed.push({ queue, id: Number(id), item: { name, data: JSON.parse(String(data)) } as JobItem });
          }
        }
        return claimed;
      });
      this.finished.clear();
      for (const { queue, id, item } of batch) {
        void this.process(processor, queue, id, item);
      }
    } catch (error) {
      this.onError(error);
      delay = 1000;
    }
    this.timer = setTimeout(() => this.wake(), delay);
  }

  private async process(processor: Processor, queue: QueueName, id: number, item: JobItem) {
    try {
      await processor(queue, item);
    } catch (error) {
      this.markFailed(item);
      this.onError(error);
    } finally {
      this.finished.set(id, this.failed.has(item));
      this.wake();
    }
  }
}
