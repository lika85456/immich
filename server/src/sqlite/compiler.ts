import {
  AliasNode,
  ColumnNode,
  ColumnUpdateNode,
  FunctionNode,
  IdentifierNode,
  RawNode,
  ReferenceNode,
  SelectAllNode,
  SelectQueryNode,
  SqliteQueryCompiler,
  TableNode,
  UpdateQueryNode,
  type OperationNode,
} from 'kysely';
import { columnTypes, type ColumnKind } from 'src/sqlite/schema.js';

type Projection = Map<string, ColumnKind | undefined>;
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const literal = (name: string) => "'" + name.replaceAll("'", "''") + "'";
const tableName = (node: OperationNode) => {
  if (TableNode.is(node)) {
    return node.table.identifier.name;
  }
  if (ReferenceNode.is(node) && ColumnNode.is(node.column)) {
    return node.column.column.name;
  }
  if (ColumnNode.is(node)) {
    return node.column.name;
  }
};

const isJson = (node: OperationNode) =>
  (RawNode.is(node) && /^\(select (?:coalesce\(json_agg\(agg\)|to_json\(obj\))/.test(node.sqlFragments[0])) ||
  (FunctionNode.is(node) && node.func === 'to_json');

function projection(query: SelectQueryNode): Projection {
  const sources = [...(query.from?.froms ?? []), ...(query.joins ?? []).map((join) => join.table)];
  const tables = new Map<string, Projection>();
  for (const source of sources) {
    const node = AliasNode.is(source) ? source.node : source;
    const table = tableName(node);
    const alias = AliasNode.is(source) && IdentifierNode.is(source.alias) ? source.alias.name : table;
    if (alias) {
      tables.set(
        alias,
        SelectQueryNode.is(node)
          ? projection(node)
          : new Map(Object.entries(columnTypes[table ?? alias] ?? columnTypes[alias] ?? {})),
      );
    }
  }
  const fields: Projection = new Map();
  for (const { selection } of query.selections ?? []) {
    const value = AliasNode.is(selection) ? selection.node : selection;
    const name =
      AliasNode.is(selection) && IdentifierNode.is(selection.alias) ? selection.alias.name : tableName(value);
    const source = ReferenceNode.is(value) && value.table ? value.table.table.identifier.name : undefined;
    const candidates = source
      ? [tables.get(source) ?? new Map(Object.entries(columnTypes[source] ?? {}))]
      : tables.values().toArray();
    if (SelectAllNode.is(value) || (ReferenceNode.is(value) && SelectAllNode.is(value.column))) {
      for (const columns of candidates) {
        for (const [key, type] of columns) {
          fields.set(key, type);
        }
      }
    } else if (name) {
      const col = tableName(value) ?? name;
      fields.set(name, isJson(value) ? 'json' : candidates.find((columns) => columns.has(col))?.get(col));
    } else {
      throw new Error(`Cannot infer SQLite JSON column for ${value.kind}`);
    }
  }
  return fields;
}

function jsonObject(alias: string, fields: Projection) {
  if (fields.size === 0) {
    throw new Error(`Unknown SQLite projection for ${alias}`);
  }
  const parts: string[] = [];
  for (const [key, type] of fields) {
    const value = quote(alias) + '.' + quote(key);
    let expression = value;
    switch (type) {
      case undefined:
      case 'date':
      case 'number':
      case 'string':
      case 'vector': {
        break;
      }
      case 'json':
      case 'array': {
        expression = `json(${value})`;
        break;
      }
      case 'buffer': {
        expression = String.raw`case when ${value} is not null then '\x' || lower(hex(${value})) end`;
        break;
      }
      case 'boolean': {
        expression = `json(case ${value} when 1 then 'true' when 0 then 'false' end)`;
        break;
      }
    }
    parts.push(literal(key), expression);
  }
  return `json_object(${parts.join(', ')})`;
}

export class ImmichSqliteCompiler extends SqliteQueryCompiler {
  protected override visitUpdateQuery(node: UpdateQueryNode) {
    const table = node.table && tableName(AliasNode.is(node.table) ? node.table.node : node.table);
    if (node.returning && table && columnTypes[table]?.updateId && columnTypes[table]?.updatedAt) {
      const fields = new Set(node.updates?.map((update) => tableName(update.column)));
      const faceState =
        table === 'asset_face' && ['ownerId', 'assetVisibility', 'assetDeletedAt'].some((key) => fields.has(key));
      if (!fields.has('updateId') && !faceState) {
        const updates = [
          ColumnUpdateNode.create(ColumnNode.create('updateId'), RawNode.createWithSql('immich_uuid_v7()')),
        ];
        if (!fields.has('updatedAt')) {
          updates.push(ColumnUpdateNode.create(ColumnNode.create('updatedAt'), RawNode.createWithSql('now()')));
        }
        return super.visitUpdateQuery(UpdateQueryNode.cloneWithUpdates(node, updates));
      }
    }
    return super.visitUpdateQuery(node);
  }

  protected override visitRaw(node: RawNode) {
    if (!isJson(node)) {
      return super.visitRaw(node);
    }
    const query = node.parameters[0];
    if (!SelectQueryNode.is(query)) {
      const name = tableName(query);
      if (name) {
        return this.append(jsonObject(name, new Map(Object.entries(columnTypes[name] ?? {}))));
      }
      throw new Error('Unsupported SQLite JSON source');
    }
    const array = node.sqlFragments[0].includes('json_agg');
    const object = jsonObject('row_json', projection(query));
    this.append('(select ' + (array ? 'json_group_array(' + object + ')' : object) + ' from ');
    this.visitNode(query);
    this.append(' as row_json)');
  }

  protected override visitFunction(node: FunctionNode) {
    if (node.func !== 'to_json') {
      return super.visitFunction(node);
    }
    const name = tableName(node.arguments[0]);
    if (!name || !columnTypes[name]) {
      throw new Error(`Unknown SQLite row type for ${name}`);
    }
    const fields = new Map(Object.entries(columnTypes[name]));
    const first = fields.keys().next().value!;
    this.append(`case when ${quote(name)}.${quote(first)} is not null then ${jsonObject(name, fields)} end`);
  }
}
