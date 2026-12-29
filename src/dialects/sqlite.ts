import { sql } from 'kysely'
import type { Catalog, CatalogRow, KeyColumn, KeyType } from '../types.ts'

type SqliteCatalogRow = CatalogRow & {
  data_type: string
  strict_table: number | bigint
  not_null: number | bigint | null
  has_primary_key_index: number | bigint
}

export const sqliteKeys: Catalog<KeyColumn> = async ({ schema, table }, db) => {
  const schemaFilter = schema === undefined ? sql`1 = 1` : sql`candidate.schema = ${schema}`
  const { rows } = await sql<SqliteCatalogRow>`
    with target as (
      select candidate.*
      from pragma_table_list as candidate
      left join pragma_database_list as attached on attached.name = candidate.schema
      where candidate.name = ${table} and ${schemaFilter}
      order by case candidate.schema when 'temp' then 0 when 'main' then 1 else attached.seq + 2 end
      limit 1
    )
    select attribute.name as column_name, attribute.type as data_type,
      target.strict as strict_table, attribute."notnull" as not_null,
      exists (
        select 1 from pragma_index_list(target.name, target.schema) where origin = 'pk'
      ) as has_primary_key_index
    from target
    join pragma_table_xinfo(target.name, target.schema) as attribute on attribute.pk > 0
    where target.type = 'table'
    order by attribute.pk
  `.execute(db)

  return rows.map(row => {
    const dataType = row.data_type.trim().toUpperCase()
    const rowId = dataType === 'INTEGER' && Number(row.has_primary_key_index) === 0
    let type: KeyType | undefined = undefined

    // Ordinary SQLite columns with integer affinity can still store non-integer values.
    if (rowId || (Number(row.strict_table) === 1 && (dataType === 'INTEGER' || dataType === 'INT'))) {
      type = 'integer'
    } else if (/\b(?:CHAR|CHARACTER|VARCHAR|NCHAR|NVARCHAR|CLOB|TEXT)\b/.test(dataType)) {
      type = 'string'
    }

    return { name: row.column_name, type, nullable: !rowId && Number(row.not_null) !== 1 }
  })
}
