import assert from 'node:assert/strict'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { Kysely, SqliteDialect, type SqliteStatement } from 'kysely'
import { createAudit, discoverAuditTables, type AuditEvent } from '../src/index.ts'

function sqliteFixture (t: TestContext) {
  const sqlite = new DatabaseSync(':memory:')

  t.after(() => sqlite.close())

  const dialect = new SqliteDialect({
    database: {
      // The test owns the in-memory database.
      close: () => {},
      prepare (source) {
        const statement = sqlite.prepare(source)

        return { reader: true, all: (parameters: readonly unknown[]) => statement.all(...parameters as SQLInputValue[]) } as SqliteStatement
      },
    },
  })

  return { sqlite, dialect }
}

test('SQLite primary-key discovery', async t => {
  type Database = {
    users: { user_number: number }
    'billing.users': { account_key: string }
    strict_keys: { id: number }
    nullable: { code: string }
    non_rowid: { id: number }
    loose: { id: number }
    untyped: { id: number | string }
  }

  const { sqlite, dialect } = sqliteFixture(t)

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

  const db = new Kysely<Database>({ dialect })

  t.after(() => db.destroy())

  await t.test('discovers main, attached, and STRICT table keys in request order', async () => {
    assert.deepEqual(await discoverAuditTables(db, ['users', 'billing.users', 'strict_keys']), [
      { table: 'users', key: 'user_number', keyType: 'integer' },
      { schema: 'billing', table: 'users', key: 'account_key', keyType: 'uuid' },
      { table: 'strict_keys', key: 'id', keyType: 'integer' },
    ])
  })

  await t.test('rejects a nullable text primary key', async () => {
    await assert.rejects(discoverAuditTables(db, ['nullable']), /Nullable primary keys.*nullable/)
  })

  await t.test('rejects a nullable INTEGER PRIMARY KEY DESC without a rowid alias', async () => {
    await assert.rejects(discoverAuditTables(db, ['non_rowid']), /Nullable primary keys.*non_rowid/)
  })

  await t.test('rejects an integer-affinity key on a non-STRICT table', async () => {
    await assert.rejects(discoverAuditTables(db, ['loose']), /Unsupported primary key type.*loose/)
  })

  await t.test('rejects a primary key without a declared type', async () => {
    await assert.rejects(discoverAuditTables(db, ['untyped']), /Unsupported primary key type.*untyped/)
  })
})

test('infers an integer bound from a quoted SQLite table', async t => {
  const { sqlite, dialect } = sqliteFixture(t)

  sqlite.exec(`
    create table items (id integer primary key, label text not null);
    insert into items values (6, 'excluded'), (7, 'hidden');
  `)

  const events: AuditEvent[] = []

  const audit = createAudit({
    mode: 'detailed',
    tables: [{ table: 'items', key: 'id', keyType: 'integer' }],
    writeAuditEvent: event => { events.push(event) },
  })

  const db = new Kysely<{ items: { id: number; label: string } }>({ dialect: audit.wrapDialect(dialect) })

  t.after(async () => {
    try {
      await db.destroy()
    } finally {
      await audit.close()
    }
  })

  const query = db.selectFrom('items').select('label').where('id', '>=', 7).compile()
  assert.match(query.sql, /"items"/)

  const { rows } = await db.executeQuery(query)
  assert.deepEqual(rows.map(row => row.label), ['hidden'])

  assert.deepEqual(events[0].tables![0].pred, { kind: 'spans', spans: [['7', null]] })
  assert.doesNotMatch(JSON.stringify(events), /hidden|select/)
})
