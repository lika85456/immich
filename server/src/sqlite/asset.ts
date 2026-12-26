import type { DatabaseSync } from 'node:sqlite';

export function registerAssetFunctions(db: DatabaseSync) {
  db.function('immich_base64', { deterministic: true }, (value) =>
    value instanceof Uint8Array ? Buffer.from(value).toString('base64') : null,
  );
}
