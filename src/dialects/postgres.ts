import { sql } from 'kysely'
import type { Catalog, CatalogRow, CatalogTypeRules, ComparisonRules } from '../types.ts'

export const postgresKeyTypes: CatalogTypeRules = {
  integer: new Set(['int2', 'int4', 'int8']),
  text: new Set(['text', 'varchar', 'bpchar']),
  nativeUuid: 'uuid',
}

export const postgresComparisons: ComparisonRules = {
  exactIntegerComparisons: true,
  nativeUuidComparisons: true,
}

export const readPostgresCatalog: Catalog<CatalogRow> = async ({ schema, table }, db) => {
  const identifier = schema === undefined
    ? sql`pg_catalog.quote_ident(${table})`
    : sql`pg_catalog.quote_ident(${schema}) || '.' || pg_catalog.quote_ident(${table})`
  const { rows } = await sql<CatalogRow>`
    select attribute.attname as column_name, data_type.typname as data_type
    from pg_catalog.pg_class as relation
    join pg_catalog.pg_index as pk on pk.indrelid = relation.oid and pk.indisprimary
    join lateral pg_catalog.unnest(pk.indkey) with ordinality as key_column(attnum, position)
      on key_column.position <= pk.indnkeyatts
    join pg_catalog.pg_attribute as attribute
      on attribute.attrelid = relation.oid and attribute.attnum = key_column.attnum
    left join pg_catalog.pg_type as data_type
      on data_type.oid = attribute.atttypid and data_type.typnamespace = 'pg_catalog'::pg_catalog.regnamespace
    where relation.oid = pg_catalog.to_regclass(${identifier})
      and relation.relkind in ('r', 'p')
    order by key_column.position
  `.execute(db)

  return rows
}
