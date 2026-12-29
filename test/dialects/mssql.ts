import { MssqlAdapter, MssqlQueryCompiler, type Dialect, type Driver } from 'kysely'

export function mssqlTestDialect (driver: Driver): Dialect {
  return {
    createAdapter: () => new MssqlAdapter(),
    createDriver: () => driver,
    createIntrospector: () => { throw new Error('Unexpected introspection') },
    createQueryCompiler: () => new MssqlQueryCompiler(),
  }
}
