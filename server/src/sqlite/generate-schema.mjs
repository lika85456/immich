import { schemaFromCode } from '@immich/sql-tools';
import { readFile, writeFile } from 'node:fs/promises';
import { format } from 'prettier';
import '../../dist/schema/index.js';
import '../../dist/schema/tables/asset-av.table.js';
import '../../dist/schema/tables/workflow-log.table.js';

const schema = schemaFromCode({
  overrides: false,
  namingStrategy: 'default',
  uuidFunction: (version) => (version === 7 ? 'immich_uuid_v7()' : 'gen_random_uuid()'),
});

if (schema.warnings.length > 0) {
  throw new Error(schema.warnings.join('\n'));
}

const types = {
  uuid: ['TEXT', 'string'],
  'character varying': ['TEXT', 'string'],
  character: ['TEXT', 'string'],
  text: ['TEXT', 'string'],
  enum: ['TEXT', 'string'],
  polygon: ['TEXT', 'string'],
  boolean: ['INTEGER', 'boolean'],
  smallint: ['INTEGER', 'number'],
  integer: ['INTEGER', 'number'],
  bigint: ['INTEGER', 'number'],
  'double precision': ['REAL', 'number'],
  real: ['REAL', 'number'],
  'timestamp with time zone': ['TEXT', 'date'],
  date: ['TEXT', 'date'],
  bytea: ['BLOB', 'buffer'],
  jsonb: ['TEXT', 'json'],
  vector: ['TEXT', 'vector'],
};

const quote = (name) => `"${name.replaceAll('"', '""')}"`;
const list = (columns) => `(${columns.map(quote).join(', ')})`;

function columnDefinition(column, metadata) {
  const [storage, kind] = column.isArray ? ['TEXT', 'array'] : types[column.type];
  metadata[column.name] = kind;
  const name = quote(column.name);
  const parts = [name, storage];
  if (!column.nullable) {
    parts.push('NOT NULL');
  }

  let value = column.default;
  if (column.tableName === 'asset_face' && column.name === 'ownerId') {
    value = "''";
  }
  if (column.tableName === 'asset_face' && column.name === 'assetVisibility') {
    value = "'timeline'";
  }
  if (value !== undefined) {
    value = value.replace('clock_timestamp()', 'now()').replace("'{}'", "'[]'");
    parts.push('DEFAULT', value.endsWith('()') ? `(${value})` : value);
  }

  if (column.enumName) {
    const { values } = schema.enums.find((item) => item.name === column.enumName);
    parts.push(`CHECK (${name} IN (${values.map((entry) => `'${entry.replaceAll("'", "''")}'`).join(', ')}))`);
  }
  if (kind === 'boolean') {
    parts.push(`CHECK (${name} IN (0, 1))`);
  }
  if (kind === 'json' || kind === 'array' || kind === 'vector') {
    const check = kind === 'json' ? `json_valid(${name})` : `json_valid(${name}) AND json_type(${name}) = 'array'`;
    parts.push(`CHECK (${name} IS NULL OR (${check}))`);
  }
  if (kind === 'string' && column.length) {
    parts.push(`CHECK (length(${name}) <= ${column.length})`);
  }
  return parts.join(' ');
}

function constraintDefinition(constraint) {
  const prefix = `CONSTRAINT ${quote(constraint.name)}`;
  switch (constraint.type) {
    case 'check': {
      const expression = constraint.expression.replace(
        '"birthDate" <= CURRENT_DATE',
        'date("birthDate") <= CURRENT_DATE',
      );
      return `${prefix} CHECK (${expression})`;
    }
    case 'unique':
      return `${prefix} UNIQUE ${list(constraint.columnNames)}`;
    case 'primary-key':
      return `${prefix} PRIMARY KEY ${list(constraint.columnNames)}`;
    case 'foreign-key': {
      const target = `${quote(constraint.referenceTableName)} ${list(constraint.referenceColumnNames)}`;
      const actions = `ON UPDATE ${constraint.onUpdate ?? 'NO ACTION'} ON DELETE ${constraint.onDelete ?? 'NO ACTION'}`;
      return `${prefix} FOREIGN KEY ${list(constraint.columnNames)} REFERENCES ${target} ${actions}`;
    }
    default:
      throw new Error(`Unknown constraint ${constraint.name}`);
  }
}

function indexDefinition(index) {
  const prefix = `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${quote(index.name)} ON ${quote(index.tableName)}`;
  let expression;
  if (index.columnNames) {
    expression = list(index.columnNames);
  } else if (index.name === 'asset_localDateTime_idx') {
    expression = '(date("localDateTime"))';
  } else if (index.name === 'asset_localDateTime_month_idx') {
    expression = `(strftime('%Y-%m', "localDateTime"))`;
  } else if (index.expression === 'll_to_earth_public(latitude, longitude)') {
    expression = '("latitude", "longitude")';
  } else if (index.using === 'gin' && index.expression.endsWith(' gin_trgm_ops')) {
    expression = `(${index.expression.split('"')[1]} COLLATE NOCASE)`;
  } else if (index.using === 'hnsw') {
    return;
  } else {
    throw new Error(`Unknown index ${index.name}`);
  }
  return `${prefix} ${expression}${index.where ? ' WHERE ' + index.where : ''};`;
}

const columnTypes = {};
const statements = [];
const updates = [];
const byName = (a, b) => (a.name < b.name ? -1 : Number(a.name > b.name));
for (const table of schema.tables.toSorted(byName)) {
  const metadata = {};
  columnTypes[table.name] = metadata;
  const definitions = [
    ...table.columns.map((column) => columnDefinition(column, metadata)),
    ...table.constraints.toSorted(byName).map(constraintDefinition),
  ];
  statements.push(`CREATE TABLE ${quote(table.name)} (\n  ${definitions.join(',\n  ')}\n) STRICT;`);
  for (const index of table.indexes.toSorted(byName)) {
    const statement = indexDefinition(index);
    if (statement) {
      statements.push(statement);
    }
  }
  if (table.triggers.some((trigger) => trigger.functionName === 'updated_at')) {
    updates.push(table.name);
  }
  statements.push('');
}

const path = new URL('./schema.ts', import.meta.url);
const existing = await readFile(path, 'utf8');
const marker = 'export const columnTypes:';
const start = existing.indexOf(marker);
if (start === -1) {
  throw new Error('Missing SQLite schema declarations');
}

const declarations = await format(
  `${marker} Record<string, Record<string, ColumnKind>> = ${JSON.stringify(columnTypes)};
  const updatedTables = ${JSON.stringify(updates)};
  const initialSchema = \`\n${statements.join('\n')}\`;\n`,
  { parser: 'typescript', singleQuote: true, printWidth: 120 },
);
const output = existing.slice(0, start) + declarations;
if (process.argv.includes('--check')) {
  if (existing !== output) {
    throw new Error('SQLite schema drift. Review the changes and add a versioned migration.');
  }
} else {
  await writeFile(path, output);
}
