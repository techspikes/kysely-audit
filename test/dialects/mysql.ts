import { MysqlDialect, type Driver } from 'kysely'

export function mysqlTestDialect (driver: Driver): MysqlDialect {
  const dialect = new MysqlDialect({ pool: () => { throw new Error('Unexpected MySQL open') } })

  dialect.createDriver = () => driver

  return dialect
}
