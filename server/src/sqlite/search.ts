import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

function normalize(value: string) {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replaceAll(/\p{M}/gu, '')
    .replaceAll('ß', 'ss')
    .replaceAll('ø', 'o')
    .replaceAll('æ', 'ae')
    .replaceAll('œ', 'oe')
    .replaceAll('ł', 'l');
}

function trigrams(text: string) {
  const values: string[] = [];
  for (const word of text.match(/[\p{L}\p{N}]+/gu) ?? []) {
    const padded = '  ' + word + ' ';
    for (let i = 0; i + 2 < padded.length; i++) {
      values.push(padded.slice(i, i + 3));
    }
  }
  return values;
}

function similarity() {
  let lastQuery: string | undefined;
  let target = new Set<string>();
  return (value: SQLInputValue, query: SQLInputValue, strict: SQLInputValue) => {
    if (typeof value !== 'string' || typeof query !== 'string') {
      return null;
    }
    if (lastQuery !== query) {
      lastQuery = query;
      target = new Set(trigrams(normalize(query)));
    }
    if (target.size === 0) {
      return 0;
    }
    const source = trigrams(normalize(value));
    let best = 0;
    for (let start = 0; start < source.length; start++) {
      if (strict ? !source[start].startsWith('  ') : !target.has(source[start])) {
        continue;
      }
      const seen = new Set<string>();
      let matches = 0;
      for (let end = start; end < source.length; end++) {
        const gram = source[end];
        if (!seen.has(gram)) {
          seen.add(gram);
          if (target.has(gram)) {
            matches++;
          }
        }
        const union = target.size + seen.size - matches;
        if (target.size / union <= best || union > target.size * 2 || (strict && gram.endsWith(' ') && matches === 0)) {
          break;
        }
        if (strict && !gram.endsWith(' ')) {
          continue;
        }
        best = Math.max(best, matches / union);
        if (best === 1) {
          return best;
        }
      }
    }
    return best;
  };
}

export function embeddingSize(value: string) {
  const vector: unknown = JSON.parse(value);
  if (!Array.isArray(vector) || vector.some((item) => !Number.isFinite(item))) {
    throw new Error('Invalid embedding');
  }
  return vector.length;
}

function cosineDistance() {
  let lastQuery: string | undefined;
  let target: number[] = [];
  let targetLength = 0;
  return (value: SQLInputValue, query: SQLInputValue) => {
    if (typeof value !== 'string' || typeof query !== 'string') {
      return null;
    }
    if (lastQuery !== query) {
      target = JSON.parse(query);
      targetLength = Math.sqrt(target.reduce((sum, item) => sum + item * item, 0));
      lastQuery = query;
    }
    const source: number[] = JSON.parse(value);
    if (!targetLength || source.length !== target.length) {
      return null;
    }
    let dot = 0;
    let norm = 0;
    for (let i = 0; i < source.length; i++) {
      dot += source[i] * target[i];
      norm += source[i] * source[i];
    }
    return norm ? Math.max(0, Math.min(2, 1 - dot / (Math.sqrt(norm) * targetLength))) : null;
  };
}

const radians = Math.PI / 180;

function distance(lat: SQLInputValue, lon: SQLInputValue, toLat: SQLInputValue, toLon: SQLInputValue) {
  const a = Number(lat) * radians;
  const b = Number(toLat) * radians;
  const halfLongitude = ((Number(toLon) - Number(lon)) * radians) / 2;
  const h = Math.sin((b - a) / 2) ** 2 + Math.cos(a) * Math.cos(b) * Math.sin(halfLongitude) ** 2;
  return 2 * 6_378_168 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function contains(polygon: SQLInputValue, longitude: SQLInputValue, latitude: SQLInputValue) {
  const rings: number[][][] = JSON.parse(String(polygon));
  const x = Number(longitude);
  const y = Number(latitude);
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [x1, y1] = ring[i];
      const [x2, y2] = ring[j];
      if (y1 > y !== y2 > y && x < ((x2 - x1) * (y - y1)) / (y2 - y1) + x1) {
        inside = !inside;
      }
    }
    if (!inside) {
      return 0;
    }
  }
  return Number(inside);
}

export function registerSearchFunctions(db: DatabaseSync) {
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS geodata_search USING fts5(
    name, alternateNames, admin1Name, admin2Name,
    content='geodata_places', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
  );
  CREATE TABLE IF NOT EXISTS country_bounds (
    id INTEGER PRIMARY KEY, west REAL, south REAL, east REAL, north REAL
  )`);
  const options = { deterministic: true };
  db.function('f_unaccent', options, (value) => (typeof value === 'string' ? normalize(value) : null));
  db.function('word_similarity', options, similarity());
  db.function('cosine_distance', options, cosineDistance());
  db.function('geo_distance', options, distance);
  db.function('geo_contains', options, contains);
}
