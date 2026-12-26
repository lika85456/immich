import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

export const sqlitePath = '/state/immich.sqlite';

export function clearPendingJobs(path = '/state/jobs.sqlite') {
  if (!existsSync(path)) {
    return;
  }
  const db = new DatabaseSync(path, { timeout: 5000 });
  try {
    db.exec("DELETE FROM jobs WHERE status IN ('active', 'waiting', 'delayed')");
  } finally {
    db.close();
  }
}

export class SqliteLocks {
  private readonly held = new Map<number, DatabaseSync>();
  private readonly prefix: string;

  constructor(prefix = sqlitePath) {
    this.prefix = prefix;
  }

  tryAcquire(lock: number) {
    if (this.held.has(lock)) {
      return false;
    }

    const db = new DatabaseSync(`${this.prefix}.lock-${lock}`);
    try {
      db.exec('BEGIN EXCLUSIVE');
      this.held.set(lock, db);
      return true;
    } catch (error) {
      db.close();
      if ((error as { errcode?: number }).errcode === 5) {
        return false;
      }
      throw error;
    }
  }

  release(lock: number) {
    this.held.get(lock)?.close();
    this.held.delete(lock);
  }

  close() {
    for (const lock of this.held.keys()) {
      this.release(lock);
    }
  }

  async run<R>(lock: number, callback: () => Promise<R>): Promise<R> {
    while (!this.tryAcquire(lock)) {
      await delay(50);
    }
    try {
      return await callback();
    } finally {
      this.release(lock);
    }
  }
}
