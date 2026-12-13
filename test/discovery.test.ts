import assert from 'node:assert/strict'
import { describe, test, type TestContext } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { type DatabaseConnection, type SqliteStatement, CamelCasePlugin, DummyDriver, Kysely, MssqlAdapter, MysqlDialect, PGliteDialect, SqliteDialect } from 'kysely'
import { createAudit, discoverAuditTables, type AuditEvent } from '../src/index.ts'

type PGliteDatabase = {
  userAccounts: { userNumber: number }
  'billing.orders': { orderUuid: string }
  orders: { orderUuid: string }
  'odd"name': { id: string }
  no_pk: { id: number }
  pairs: { a: number; b: number }
  amounts: { id: number }
  domain_keys: { id: number }
  missing: { id: number }
  user_accounts: { user_number: number }
  'billing..orders': { id: number }
}

async function pgliteCatalog (t: TestContext) {
  const pglite = new PGlite()
  t.after(() => pglite.close())
  await pglite.exec(`
    create table user_accounts (id integer not null, user_number bigint, primary key (user_number) include (id));
    create schema billing;
    create table public.orders (id bigint primary key);
    create table billing.orders (order_uuid uuid primary key);
    create table "odd""name" (id text primary key);
    create table no_pk (id integer unique not null);
    create table pairs (a integer, b integer, primary key (a, b));
    create table amounts (id numeric primary key);
    create domain local_id as bigint;
    create table domain_keys (id local_id primary key);
    insert into user_accounts values (7, 9007199254740993);
    insert into billing.orders values ('00000000-0000-0000-0000-000000000001');
    insert into "odd""name" values ('00000000-0000-0000-0000-000000000007');
  `)
  const newDialect = () => new PGliteDialect({ pglite })
  const db = new Kysely<PGliteDatabase>({ dialect: newDialect() })

  return { pglite, db, newDialect }
}

async function sqliteCatalog (t: TestContext) {
  let DatabaseSync: typeof import('node:sqlite').DatabaseSync | undefined = undefined
  try {
    const sqlite = await import('node:sqlite')
    DatabaseSync = sqlite.DatabaseSync
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') { throw error }

    t.skip('node:sqlite is unavailable in this Node.js version')

    return
  }

  const sqlite = new DatabaseSync(':memory:')
  t.after(() => sqlite.close())
  sqlite.exec(`
    create table users (user_number integer primary key);
    create table nullable (code text primary key);
    create table non_rowid (id integer primary key desc);
    create table loose (id int primary key not null);
    create table untyped (id primary key not null);
    create table strict_keys (id int primary key) strict;
    attach ':memory:' as billing;
    create table billing.users (account_key text primary key not null);
  `)
  const dialect = new SqliteDialect({
    database: {
      close: () => {},
      prepare (source) {
        const statement = sqlite.prepare(source)

        return { reader: true, all: (parameters: readonly unknown[]) => statement.all(...parameters as import('node:sqlite').SQLInputValue[]) } as SqliteStatement
      },
    },
  })
  type Database = {
    users: { user_number: number }
    'billing.users': { account_key: string }
    strict_keys: { id: number }
    nullable: { code: string }
    non_rowid: { id: number }
    loose: { id: number }
    untyped: { id: number | string }
  }
  const db = new Kysely<Database>({ dialect })
  t.after(() => db.destroy())

  return db
}

function discoveryDatabase (t: TestContext, adapter?: MssqlAdapter) {
  const dialect = new SqliteDialect({ database: () => { throw new Error('Unexpected SQLite open') } })

  if (adapter) {
    dialect.createAdapter = () => adapter
  }

  const db = new Kysely<{ users: { id: number } }>({ dialect })
  t.after(() => db.destroy())

  return db
}

test('Discovering and applying audit keys', async t => {
  const { db, newDialect } = await pgliteCatalog(t)
  const names = db.withPlugin(new CamelCasePlugin())
  const expected = [
    { table: 'user_accounts', key: 'user_number', keyType: 'integer' },
    { schema: 'billing', table: 'orders', key: 'order_uuid', keyType: 'native-uuid' },
    { table: 'odd"name', key: 'id', keyType: 'uuid' },
  ]

  await t.test('discovers PGlite keys and uses them to audit queries through a naming plugin', async t => {
    const tables = await discoverAuditTables(names, ['userAccounts', 'billing.orders', 'odd"name'])
    assert.deepEqual(tables, expected)

    const events: AuditEvent[] = []
    const audit = createAudit({ mode: 'detailed', tables, writeAuditEvent: event => { events.push(event) } })
    t.after(() => audit.close())
    const monitored = new Kysely<PGliteDatabase>({ dialect: audit.wrapDialect(newDialect()), plugins: [new CamelCasePlugin()] })
    await monitored.selectFrom('userAccounts').select('userNumber').execute()
    await monitored.selectFrom('billing.orders').select('orderUuid').execute()
    await monitored.selectFrom('odd"name').select('id').execute()
    assert.deepEqual(events.map(event => event.tables![0]), [
      { table: 'user_accounts', ids: ['9007199254740993'], rows: 1 },
      { table: 'billing.orders', ids: ['00000000-0000-0000-0000-000000000001'], rows: 1 },
      { table: '"odd""name"', ids: ['00000000-0000-0000-0000-000000000007'], rows: 1 },
    ])
  })

  await t.test('applies the requested ShortUUID format only to discovered text keys', async () => {
    const discovered = await discoverAuditTables(names, ['userAccounts', 'billing.orders', 'odd"name'], { uuidFormat: 'short' })

    assert.deepEqual(discovered, [
      expected[0],
      expected[1],
      { table: 'odd"name', key: 'id', keyType: 'uuid', uuidFormat: 'short' },
    ])
  })

  await t.test('uses the default UUID representation for explicit standard text keys', async () => {
    assert.deepEqual(await discoverAuditTables(names, ['odd"name'], { uuidFormat: 'standard' }), [
      { table: 'odd"name', key: 'id', keyType: 'uuid' },
    ])
  })

  await t.test('discovers main, attached, and STRICT SQLite table keys in request order', async t => {
    const sqlite = await sqliteCatalog(t)

    if (!sqlite) {
      return
    }

    assert.deepEqual(await discoverAuditTables(sqlite, ['users', 'billing.users', 'strict_keys']), [
      { table: 'users', key: 'user_number', keyType: 'integer' },
      { schema: 'billing', table: 'users', key: 'account_key', keyType: 'uuid' },
      { table: 'strict_keys', key: 'id', keyType: 'integer' },
    ])
  })
})

test('Resolving catalog table names', async t => {
  const { pglite, db } = await pgliteCatalog(t)

  await t.test('resolves an unqualified PGlite table on the current search path', async () => {
    await pglite.exec('set search_path to billing, public')
    try {
      assert.deepEqual(await discoverAuditTables(db, ['orders']), [
        { table: 'orders', key: 'order_uuid', keyType: 'native-uuid' },
      ])
    } finally {
      await pglite.exec('reset search_path')
    }
  })

  await t.test('resolves a PGlite table qualified by withSchema', async () => {
    assert.deepEqual(await discoverAuditTables(db.withSchema('billing'), ['orders']), [
      { schema: 'billing', table: 'orders', key: 'order_uuid', keyType: 'native-uuid' },
    ])
  })

  await t.test('rejects names that resolve to the same table after plugins run', async () => {
    const names = db.withPlugin(new CamelCasePlugin())

    await assert.rejects(discoverAuditTables(names, ['userAccounts', 'user_accounts']), /Duplicate audit table name/)
  })

  await t.test('rejects a name with an empty schema or table component', async () => {
    await assert.rejects(discoverAuditTables(db, ['billing..orders']), /Invalid audit table name/)
  })

  await t.test('binds MySQL catalog names and resolves bare names in the current database', async t => {
    const queries: import('kysely').CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({
      executeQuery: async (query: import('kysely').CompiledQuery) => {
        queries.push(query)

        return { rows: [{ column_name: 'account_key', data_type: 'varchar' }] }
      },
    } as DatabaseConnection)
    const dialect = new MysqlDialect({ pool: () => { throw new Error('Unexpected MySQL open') } })
    dialect.createDriver = () => driver
    const db = new Kysely<{ users: { account_key: string }; 'billing.accounts': { account_key: string } }>({ dialect })
    t.after(() => db.destroy())

    assert.deepEqual(await discoverAuditTables(db, ['users', 'billing.accounts']), [
      { table: 'users', key: 'account_key', keyType: 'uuid' },
      { schema: 'billing', table: 'accounts', key: 'account_key', keyType: 'uuid' },
    ])
    assert.match(queries[0].sql, /database\(\)/i)
    assert.match(queries[0].sql, /constraint_name = 'PRIMARY'/i)
    assert.deepEqual(queries[0].parameters, ['users'])
    assert.deepEqual(queries[1].parameters, ['billing', 'accounts'])
  })
})

test('Rejecting unsupported primary keys', async t => {
  const { db } = await pgliteCatalog(t)

  await t.test('reports a missing primary key for an existing PGlite table', async () => {
    await assert.rejects(discoverAuditTables(db, ['no_pk']), /No primary key found.*no_pk/)
  })

  await t.test('reports a missing primary key for an unknown PGlite table', async () => {
    await assert.rejects(discoverAuditTables(db, ['missing']), /No primary key found.*missing/)
  })

  await t.test('rejects a composite primary key in PGlite', async () => {
    await assert.rejects(discoverAuditTables(db, ['pairs']), /Composite primary keys.*pairs/)
  })

  await t.test('rejects a numeric primary key in PGlite', async () => {
    await assert.rejects(discoverAuditTables(db, ['amounts']), /Unsupported primary key type.*amounts/)
  })

  await t.test('rejects a user-defined domain even when backed by bigint', async () => {
    await assert.rejects(discoverAuditTables(db, ['domain_keys']), /Unsupported primary key type.*domain_keys/)
  })

  await t.test('SQLite column metadata', async t => {
    const sqlite = await sqliteCatalog(t)

    if (!sqlite) {
      return
    }

    await t.test('rejects a nullable text primary key', async () => {
      await assert.rejects(discoverAuditTables(sqlite, ['nullable']), /Nullable primary keys.*nullable/)
    })

    await t.test('rejects a nullable INTEGER PRIMARY KEY DESC without a rowid alias', async () => {
      await assert.rejects(discoverAuditTables(sqlite, ['non_rowid']), /Nullable primary keys.*non_rowid/)
    })

    await t.test('rejects an integer-affinity key on a non-STRICT table', async () => {
      await assert.rejects(discoverAuditTables(sqlite, ['loose']), /Unsupported primary key type.*loose/)
    })

    await t.test('rejects a primary key without a declared type', async () => {
      await assert.rejects(discoverAuditTables(sqlite, ['untyped']), /Unsupported primary key type.*untyped/)
    })
  })
})

describe('Validating discovery requests', () => {
  test('returns an empty result without connecting when no tables are requested', async t => {
    const db = discoveryDatabase(t)

    assert.deepEqual(await discoverAuditTables(db, []), [])
  })

  test('rejects an invalid text UUID format', async t => {
    const db = discoveryDatabase(t)

    // @ts-expect-error JavaScript callers can supply unsupported option values.
    await assert.rejects(discoverAuditTables(db, ['users'], { uuidFormat: 'base64' }), {
      name: 'TypeError', message: 'Invalid UUID format',
    })
  })

  test('rejects an unsupported catalog adapter before connecting', async t => {
    const db = discoveryDatabase(t, new MssqlAdapter())

    await assert.rejects(discoverAuditTables(db, ['users']), /requires a built-in PostgreSQL, PGlite, MySQL, or SQLite dialect/)
  })

  test('rejects a name that a plugin rewrites to a derived source', async t => {
    const db = discoveryDatabase(t)
    const derived = db.selectFrom(db.selectFrom('users').select('id').as('filtered')).selectAll().toOperationNode()
    const filtered = db.withPlugin({
      transformQuery: () => derived,
      transformResult: async ({ result }) => result,
    })

    await assert.rejects(discoverAuditTables(filtered, ['users']), /Could not resolve audit table "users" to a base table/)
  })
})
