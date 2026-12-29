import { sql } from 'kysely'
import type { Catalog, CatalogRow, CatalogTypeRules } from '../types.ts'

type MssqlCatalogRow = CatalogRow & { is_nullable: boolean }

export const mssqlKeyTypes: CatalogTypeRules = {
  integer: new Set(['tinyint', 'smallint', 'int', 'bigint']),
  text: new Set(['char', 'nchar', 'varchar', 'nvarchar']),
  nativeUuid: 'uniqueidentifier',
}

export const readMssqlCatalog: Catalog<MssqlCatalogRow> = async ({ schema, table }, db) => {
  const identifier = schema === undefined
    ? sql`quotename(${table})`
    : sql`quotename(${schema}) + N'.' + quotename(${table})`
  const { rows } = await sql<MssqlCatalogRow>`
    select attribute.name as column_name, data_type.name as data_type, attribute.is_nullable
    from sys.key_constraints as pk
    join sys.index_columns as key_column
      on key_column.object_id = pk.parent_object_id and key_column.index_id = pk.unique_index_id
    join sys.columns as attribute
      on attribute.object_id = key_column.object_id and attribute.column_id = key_column.column_id
    left join sys.types as data_type
      on data_type.user_type_id = attribute.user_type_id and data_type.is_user_defined = 0
    where pk.parent_object_id = object_id(${identifier})
      and pk.type = 'PK'
      and key_column.key_ordinal > 0
    order by key_column.key_ordinal
  `.execute(db)

  return rows
}
