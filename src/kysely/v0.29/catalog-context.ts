import { SelectQueryNode, SelectionNode, TableNode, createQueryId } from 'kysely'
import type { Kysely, QueryExecutor } from 'kysely'
import type { TableIdentity } from '../../types.ts'

function resolveTable (name: string, executor: QueryExecutor): TableIdentity {
  const parts = name.split('.')

  if (parts.length > 2 || parts.some(part => part.length === 0 || part.includes('\0'))) {
    throw new TypeError(`Invalid audit table name: ${JSON.stringify(name)}`)
  }

  const source = parts.length === 1 ? TableNode.create(parts[0]) : TableNode.createWithSchema(parts[0], parts[1])
  const select = SelectQueryNode.cloneWithSelections(SelectQueryNode.createFrom([source]), [SelectionNode.createSelectAll()])
  const from = executor.transformQuery(select, createQueryId()).from?.froms

  if (from?.length !== 1 || !TableNode.is(from[0])) {
    throw new Error(`Could not resolve audit table ${JSON.stringify(name)} to a base table`)
  }

  const { identifier, schema } = from[0].table

  return schema === undefined ? { table: identifier.name } : { schema: schema.name, table: identifier.name }
}

export function catalogContext<DB> (db: Kysely<DB>, names: readonly string[]) {
  const executor = db.getExecutor()
  const tables = names.map(name => resolveTable(name, executor))

  return {
    tables,
    get adapter () {
      return executor.adapter
    },
  }
}
