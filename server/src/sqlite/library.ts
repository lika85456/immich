import type { DatabaseSync } from 'node:sqlite';

export function registerLibraryFunctions(db: DatabaseSync) {
  db.function('immich_directory', { deterministic: true }, (path) => {
    const value = String(path);
    return value.slice(0, value.lastIndexOf('/') + 1);
  });
  db.function('immich_basename', { deterministic: true }, (path) => {
    const value = String(path);
    return value.slice(value.lastIndexOf('/') + 1);
  });
}
