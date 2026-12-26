import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { v7 } from 'uuid';
import { registerAssetFunctions } from 'src/sqlite/asset.js';
import { registerLibraryFunctions } from 'src/sqlite/library.js';
import { registerSearchFunctions } from 'src/sqlite/search.js';

export function registerFunctions(db: DatabaseSync) {
  db.function('gen_random_uuid', () => randomUUID());
  db.function('immich_uuid_v7', { varargs: true }, (value) =>
    value === undefined ? v7() : v7({ msecs: Date.parse(String(value)) }),
  );
  db.function('now', () => new Date().toISOString());
  db.function('clock_timestamp', () => new Date().toISOString());
  db.function('date_trunc', { deterministic: true }, (part, value) => {
    if (value === null) {
      return null;
    }
    const date = new Date(String(value));
    date.setUTCHours(0, 0, 0, 0);
    const unit = String(part).toLowerCase();
    if (unit === 'month' || unit === 'year') {
      date.setUTCDate(1);
    }
    if (unit === 'year') {
      date.setUTCMonth(0);
    }
    return date.toISOString();
  });
  db.function('date_part', { deterministic: true }, (part, value) => {
    if (value === null) {
      return null;
    }
    const date = new Date(String(value));
    switch (String(part).toLowerCase()) {
      case 'year': {
        return date.getUTCFullYear();
      }
      case 'month': {
        return date.getUTCMonth() + 1;
      }
      case 'day': {
        return date.getUTCDate();
      }
      case 'epoch': {
        return date.getTime() / 1000;
      }
      default: {
        throw new Error(`Unsupported date part: ${part}`);
      }
    }
  });
  db.function('make_date', { deterministic: true }, (year, month, day) =>
    new Date(Date.UTC(Number(year), Number(month) - 1, Number(day))).toISOString().slice(0, 10),
  );
  registerSearchFunctions(db);
  registerAssetFunctions(db);
  registerLibraryFunctions(db);
}
