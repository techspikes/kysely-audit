import { sql } from 'kysely'
import type { Catalog, CatalogRow, CatalogTypeRules, ComparisonRules } from '../types.ts'

export const mysqlKeyTypes: CatalogTypeRules = {
  integer: new Set(['tinyint', 'smallint', 'mediumint', 'int', 'bigint']),
  text: new Set(['char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext']),
}

export const mysqlComparisons: ComparisonRules = {
  // MySQL can compare BIGINT parameters through a floating-point conversion.
  exactIntegerComparisons: false,
  nativeUuidComparisons: false,
}

export const readMysqlCatalog: Catalog<CatalogRow> = async ({ schema, table }, db) => {
  const database = schema === undefined ? sql`database()` : sql.val(schema)
  const { rows } = await sql<CatalogRow>`
    select key_column.column_name as column_name, attribute.data_type as data_type
    from information_schema.key_column_usage as key_column
    join information_schema.columns as attribute
      on cast(attribute.table_schema as binary) = cast(key_column.table_schema as binary)
      and cast(attribute.table_name as binary) = cast(key_column.table_name as binary)
      and attribute.column_name = key_column.column_name
    where cast(key_column.table_schema as binary) = cast(${database} as binary)
      and cast(key_column.table_name as binary) = cast(${table} as binary)
      and key_column.constraint_name = 'PRIMARY'
    order by key_column.ordinal_position
  `.execute(db)

  return rows
}
