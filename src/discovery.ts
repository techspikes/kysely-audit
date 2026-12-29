import { MssqlAdapter, MysqlAdapter, PostgresAdapter, SqliteAdapter } from 'kysely'
import type { DialectAdapter, Kysely } from 'kysely'
import { mssqlKeyTypes, readMssqlCatalog } from './dialects/mssql.ts'
import { mysqlKeyTypes, readMysqlCatalog } from './dialects/mysql.ts'
import { postgresKeyTypes, readPostgresCatalog } from './dialects/postgres.ts'
import { sqliteKeys } from './dialects/sqlite.ts'
import { catalogContext } from './kysely/index.ts'
import { isUuidFormat } from './range.ts'
import type { Catalog, CatalogRow, CatalogTypeRules, DiscoverAuditOptions, KeyColumn, KeyType, TableConfig } from './types.ts'

type TableName<DB> = Extract<keyof DB, string> | `${string}.${Extract<keyof DB, string>}`

function classifyKeyType (dataType: string | null, types: CatalogTypeRules): KeyType | undefined {
  if (dataType === null) {
    return undefined
  }

  const normalized = dataType.toLowerCase()

  if (dataType === types.nativeUuid) {
    return 'native-uuid'
  }

  if (types.integer.has(normalized)) {
    return 'integer'
  }

  if (types.text.has(normalized)) {
    return 'string'
  }
}

function catalogFromRows (readRows: Catalog<CatalogRow>, types: CatalogTypeRules): Catalog<KeyColumn> {
  return async (table, db) => {
    const rows = await readRows(table, db)

    return rows.map(row => ({
      name: row.column_name,
      type: classifyKeyType(row.data_type, types),
      nullable: row.is_nullable,
    }))
  }
}

function catalogFor (adapter: DialectAdapter): Catalog<KeyColumn> {
  if (adapter instanceof PostgresAdapter) {
    return catalogFromRows(readPostgresCatalog, postgresKeyTypes)
  }

  if (adapter instanceof MysqlAdapter) {
    return catalogFromRows(readMysqlCatalog, mysqlKeyTypes)
  }

  if (adapter instanceof MssqlAdapter) {
    return catalogFromRows(readMssqlCatalog, mssqlKeyTypes)
  }

  if (adapter instanceof SqliteAdapter) {
    return sqliteKeys
  }

  throw new Error('Primary-key discovery requires a built-in PostgreSQL, PGlite, MySQL, SQL Server, or SQLite dialect')
}

/**
 * Discover single-column primary keys for explicitly selected tables.
 * Supply names as written in monitored queries, including any schema qualifier.
 */
export async function discoverAuditTables<DB> (
  db: Kysely<DB>,
  names: readonly TableName<NoInfer<DB>>[],
  options: DiscoverAuditOptions = {}
): Promise<TableConfig[]> {
  const { uuidFormat = 'standard' } = options

  if (!isUuidFormat(uuidFormat)) {
    throw new TypeError('Invalid UUID format')
  }

  if (names.length === 0) {
    return []
  }

  const context = catalogContext(db, names)
  const { tables } = context
  const unique = new Set(tables.map(({ schema, table }) => JSON.stringify([schema, table])))

  if (unique.size !== tables.length) {
    throw new TypeError('Duplicate audit table name')
  }

  const catalog = catalogFor(context.adapter)
  const metadataDb = db.withoutPlugins()
  const configured: TableConfig[] = []

  for (const [index, table] of tables.entries()) {
    const label = JSON.stringify(names[index])
    const keys = await catalog(table, metadataDb)

    if (keys.length === 0) {
      throw new Error(`No primary key found for audit table ${label}; verify the table name and metadata access`)
    }

    if (keys.length > 1) {
      throw new Error(`Composite primary keys are not supported for audit table ${label}`)
    }

    const [key] = keys

    if (key.nullable) {
      throw new Error(`Nullable primary keys are not supported for audit table ${label}`)
    }

    if (!key.type) {
      throw new Error(`Unsupported primary key type for audit table ${label}`)
    }

    const identity = { ...table, key: key.name }

    if (key.type === 'string') {
      configured.push({
        ...identity,
        keyType: 'uuid',
        ...(uuidFormat !== 'standard' && { uuidFormat }),
      })
    } else {
      configured.push({ ...identity, keyType: key.type })
    }
  }

  return configured
}
