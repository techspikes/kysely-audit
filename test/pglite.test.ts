import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { ColumnNode, Kysely, PGliteDialect, SelectionNode, SelectQueryNode, TableNode, createQueryId, sql } from 'kysely'
import { createAudit, discoverAuditTables, type AuditEvent, type AuditInterval, type AuditOptions } from '../src/index.ts'

type IntegerId = number | bigint
type UuidItem = { id: string; label: string }
type Database = {
  users: { id: IntegerId; name: string }
  orders: { id: IntegerId; user_id: IntegerId }
  accounts: { code: string; note: string }
  private_accounts: { code: string; note: string }
  'audit_demo.things': { id: IntegerId }
  things: { id: IntegerId }
  uuid_items: UuidItem
  uuid_text_items: UuidItem
  uuid_hex_items: UuidItem
  short_uuid_items: { id: string; created_at: string }
}

const tables: AuditOptions['tables'] = [
  { table: 'users', key: 'id', keyType: 'integer' },
  { table: 'orders', key: 'id', keyType: 'integer' },
  { table: 'accounts', key: 'code', keyType: 'string', exactStringEquality: true },
  { table: 'private_accounts', key: 'code', keyType: 'string' },
  { schema: 'audit_demo', table: 'things', key: 'id', keyType: 'integer' },
  { schema: 'public', table: 'things', key: 'id', keyType: 'integer' },
  { schema: 'audit_demo', table: 'literal_keys', key: 'source.id', keyType: 'integer' },
  { table: 'uuid_items', key: 'id', keyType: 'native-uuid' },
  { table: 'uuid_text_items', key: 'id', keyType: 'uuid' },
  { table: 'uuid_hex_items', key: 'id', keyType: 'uuid', uuidFormat: 'hex' },
  { table: 'short_uuid_items', key: 'id', keyType: 'uuid', uuidFormat: 'short' },
]

const early = '019535d9-3df7-79fb-b466-fa907fa17f90'
const next = '019535d9-3df7-79fb-b466-fa907fa17f91'
const later = '019535d9-3df8-79fb-b466-fa907fa17f90'
const after = '019535d9-3df8-79fb-b466-fa907fa17f91'
// These Flickr Base58 UUIDv7 fixtures reverse order at the final uppercase letter.
const shortMin = '1ckw6bnAFZkQjVX4sbpJiW'
const shortMax = '1ckw6bnAFZkQjVX4sbpJiq'
const shortOutside = '1ckw6bnAFZkQjVX4sbpJjd'

async function fixture (t: TestContext, mode: AuditOptions['mode'] = 'detailed') {
  const pglite = new PGlite()
  const events: AuditEvent[] = []

  const audit = createAudit({ mode, tables, writeAuditEvent: event => { events.push(event) } })
  const db = new Kysely<Database>({ dialect: audit.wrapDialect(new PGliteDialect({ pglite })) })

  t.after(async () => {
    await db.destroy()
    await audit.close()
  })

  await pglite.exec(`
    create table users (id bigint primary key, name text not null);
    create table orders (id bigint primary key, user_id bigint not null);
    create table accounts (code text collate "C" primary key, note text not null);
    create table private_accounts (code text primary key, note text not null);
    create schema audit_demo;
    create table audit_demo.things (id bigint primary key);
    create table public.things (id bigint primary key);
    create table audit_demo.literal_keys ("source.id" bigint primary key);
    insert into users values (1, 'Alice'), (2, 'Bob'), (9007199254740993, 'Carol');
    insert into orders values (10, 1), (20, 1), (30, 999);
    insert into accounts values ('001', 'test'), ('a', 'test');
    insert into private_accounts values ('a', 'test');
    insert into audit_demo.things values (42);
    insert into public.things values (43);
    insert into audit_demo.literal_keys values (44);
    create table uuid_items (id uuid primary key, label text not null);
    insert into uuid_items values ('${early}', 'early'), ('${next}', 'next'), ('${later}', 'later'), ('${after}', 'after');
    create table uuid_text_items (id text collate "C" primary key, label text not null);
    insert into uuid_text_items select id::text, label from uuid_items;
    create table uuid_hex_items (id text collate "C" primary key, label text not null);
    insert into uuid_hex_items select replace(id::text, '-', ''), label from uuid_items;
    create table short_uuid_items (id text collate "C" primary key, created_at date not null);
    insert into short_uuid_items values
      ('${shortOutside}', '2026-10-31'), ('${shortMax}', '2026-11-01'),
      ('${shortMin}', '2026-11-02'), ('invalid', '2026-11-03');
  `)

  return { audit, db, events }
}

function scope (event: AuditEvent, table: string, source?: 'unresolved' | 'predicate' | 'returned_ids') {
  const entry = event.tables?.find(entry => entry.table === table)
  assert.ok(entry, `Missing scope for ${table}`)

  if (source === 'unresolved' || (source === undefined && entry.miss)) {
    return entry.miss
  }

  if (source === 'predicate' || entry.pred) {
    return entry.pred
  }

  return entry.ids
}

const intervals = (...bounds: AuditInterval[]) => ({
  kind: 'spans',
  spans: bounds.map(([from, to]) => from === to ? [from] : [from, to]),
})

const all = { kind: 'all' }
const unknown = 1

test('Returned keys and joins', async t => {
  const { db, events } = await fixture(t)

  const users = () => db.selectFrom('users')
  const joined = () => db.selectFrom('users as u').innerJoin('orders as o', 'o.user_id', 'u.id')
  const left = () => db.selectFrom('users as u').leftJoin('orders as o', join =>
    join.onRef('o.user_id', '=', 'u.id').on('o.id', 'in', [10, 20]).on('u.id', '=', 1))

  await t.test('records all returned keys from a single-table wildcard', async () => {
    await users().selectAll().orderBy('id').execute()
    assert.deepEqual(scope(events.at(-1)!, 'users', 'returned_ids'), ['1', '2', '9007199254740993'])
  })

  await t.test('omits key scope when a key projection returns no rows', async () => {
    await users().select('id').where('id', '=', 999).execute()
    assert.deepEqual(scope(events.at(-1)!, 'users'), undefined)
  })

  await t.test('records the sole source key from an alias-qualified wildcard', async () => {
    const rows = await db.selectFrom('audit_demo.things as t').selectAll('t').execute()
    assert.deepEqual(rows, [{ id: 42 }])
    assert.deepEqual(events.at(-1)!.tables, [{ table: 'audit_demo.things', ids: ['42'], rows: 1 }])
  })

  await t.test('records the sole source key from a schema-qualified wildcard', async () => {
    const rows = await db.selectFrom('audit_demo.things').selectAll('audit_demo.things').execute()
    assert.deepEqual(rows, [{ id: 42 }])
    assert.deepEqual(events.at(-1)!.tables, [{ table: 'audit_demo.things', ids: ['42'], rows: 1 }])
  })

  await t.test('records a compiled key whose literal name contains a dot', async () => {
    const query = SelectQueryNode.cloneWithSelections(
      SelectQueryNode.createFrom([TableNode.createWithSchema('audit_demo', 'literal_keys')]),
      [SelectionNode.create(ColumnNode.create('source.id'))]
    )

    const result = await db.executeQuery(db.getExecutor().compileQuery(query, createQueryId()))

    assert.deepEqual(result.rows, [{ 'source.id': 44 }])
    assert.deepEqual(events.at(-1)!.tables, [{ table: 'audit_demo.literal_keys', ids: ['44'], rows: 1 }])
  })

  await t.test('attributes joined keys to their tables through distinct aliases', async () => {
    const results = await joined().select(['u.id as user_id', 'o.id as order_id']).orderBy('o.id').execute()
    assert.deepEqual(results, [{ user_id: 1, order_id: 10 }, { user_id: 1, order_id: 20 }])
    assert.deepEqual(scope(events.at(-1)!, 'users'), ['1'])
    assert.deepEqual(scope(events.at(-1)!, 'orders'), ['10', '20'])
  })

  await t.test('infers all candidates for a joined table whose key was omitted', async () => {
    await joined().select('u.id as user_id').execute()
    assert.deepEqual(scope(events.at(-1)!, 'users'), ['1'])
    assert.deepEqual(scope(events.at(-1)!, 'orders'), all)
  })

  await t.test('falls back to predicate scope when joined keys have conflicting labels', async () => {
    await joined().select(['u.id', 'o.id']).where('u.id', '=', 1).execute()
    assert.deepEqual(scope(events.at(-1)!, 'users'), intervals(['1', '1']))
    assert.deepEqual(scope(events.at(-1)!, 'orders'), all)
  })

  await t.test('infers a bound for the filtered key in an inner join', async () => {
    await db.selectFrom('users as u').innerJoin('orders as o', 'o.id', 'u.id')
      .select('u.name').where('u.id', '=', 1).execute()
    assert.deepEqual(scope(events.at(-1)!, 'users'), intervals(['1', '1']))
    assert.deepEqual(scope(events.at(-1)!, 'orders'), all)
  })

  await t.test('combines key candidates for both aliases in a self join', async () => {
    const rows = await db.selectFrom('users as first').innerJoin('users as second', join => join
      .on('first.id', '=', 1).on('second.id', '=', 2))
      .select(['first.name as first', 'second.name as second']).execute()

    assert.deepEqual(rows, [{ first: 'Alice', second: 'Bob' }])
    assert.deepEqual(events.at(-1)!.tables, [{
      table: 'users', pred: intervals(['1', '2']), rows: 1,
    }])
  })

  await t.test('leaves an unqualified key unresolved when the audit cannot distinguish its join source', async () => {
    const rows = await users().select('users.name').innerJoin('accounts', join => join.on('accounts.code', '=', 'a'))
      .where('id', '=', 1).execute()

    assert.deepEqual(rows, [{ name: 'Alice' }])
    assert.deepEqual(scope(events.at(-1)!, 'users', 'unresolved'), 1)
  })

  await t.test('falls back to predicate scope when a join wildcard can overwrite a key', async () => {
    const rows = await db.selectFrom('users').innerJoin('orders', 'orders.user_id', 'users.id')
      .selectAll().where('users.id', '=', 1).orderBy('orders.id').execute()

    assert.deepEqual(rows.map(row => row.id), [10, 20])
    assert.deepEqual(events.at(-1)!.tables, [
      { table: 'users', pred: intervals(['1', '1']), rows: 2 },
      { table: 'orders', pred: all, rows: 2 },
    ])
  })

  await t.test('applies LEFT JOIN restrictions to the unpreserved side', async () => {
    await left().select('u.name').execute()
    assert.deepEqual(scope(events.at(-1)!, 'users'), all)
    assert.deepEqual(scope(events.at(-1)!, 'orders'), intervals(['10', '10'], ['20', '20']))
  })

  await t.test('omits null keys from unmatched LEFT JOIN rows', async () => {
    const rows = await left().select('o.id as order_id').orderBy('o.id').execute()
    assert.ok(rows.some(row => row.order_id === null))
    assert.deepEqual(scope(events.at(-1)!, 'orders'), ['10', '20'])
  })

  await t.test('applies RIGHT JOIN restrictions to the unpreserved side', async () => {
    await db.selectFrom('users as u').rightJoin('orders as o', join =>
      join.onRef('o.user_id', '=', 'u.id').on('o.id', '=', 10).on('u.id', '=', 1))
      .select('u.name').execute()
    assert.deepEqual(scope(events.at(-1)!, 'users'), intervals(['1', '1']))
    assert.deepEqual(scope(events.at(-1)!, 'orders'), all)
  })

  await t.test('keeps all candidates on both preserved sides of a FULL JOIN', async () => {
    await db.selectFrom('users as u').fullJoin('orders as o', join =>
      join.onRef('o.user_id', '=', 'u.id').on('o.id', '=', 10)).select('u.name').execute()
    assert.deepEqual(scope(events.at(-1)!, 'users'), all)
    assert.deepEqual(scope(events.at(-1)!, 'orders'), all)
  })
})

test('Predicate scope inference', async t => {
  const { db, events } = await fixture(t)

  const users = () => db.selectFrom('users').select('users.name')
  const accounts = () => db.selectFrom('accounts').select('note')

  await t.test('reports all candidates when the query omits both a key projection and a predicate', async () => {
    assert.equal((await db.selectFrom('users').select('name').execute()).length, 3)
    assert.equal(events.at(-1)!.tables![0].rows, 3)
    assert.equal(events.at(-1)!.run!.trace, undefined)
    assert.deepEqual(scope(events.at(-1)!, 'users', 'predicate'), all)
  })

  await t.test('records predicate scope for a zero-column projection', async () => {
    const rows = await db.selectFrom('users').where('id', '=', 1).execute()
    assert.deepEqual(rows, [{}])
    assert.deepEqual(events.at(-1)!.tables, [{ table: 'users', pred: intervals(['1', '1']), rows: 1 }])
  })

  await t.test('reverses comparisons with a key on the right-hand side', async () => {
    const rows = await users().where(eb => eb(eb.val<IntegerId>(2), '>', eb.ref('users.id'))).execute()
    assert.deepEqual(rows, [{ name: 'Alice' }])
    assert.deepEqual(scope(events.at(-1)!, 'users', 'predicate'), intervals([null, '1']))
  })

  await t.test('leaves an unsupported right-hand key comparison unresolved', async () => {
    const rows = await users().where(eb => eb(eb.val<IntegerId>(1), '!=', eb.ref('users.id'))).orderBy('users.id').execute()
    assert.deepEqual(rows, [{ name: 'Bob' }, { name: 'Carol' }])
    assert.deepEqual(events.at(-1)!.tables, [{ table: 'users', miss: 1, rows: 2 }])
  })

  await t.test('leaves the scope unresolved when a function is applied to the key', async () => {
    const rows = await users().where(eb => eb(eb.fn<number>('abs', ['users.id']), '=', 2)).execute()
    assert.deepEqual(rows, [{ name: 'Bob' }])
    assert.deepEqual(events.at(-1)!.tables, [{ table: 'users', miss: 1, rows: 1 }])
  })

  await t.test('leaves BETWEEN unresolved when its upper bound is a column', async () => {
    const rows = await users().innerJoin('orders', 'orders.user_id', 'users.id')
      .where(eb => eb.between('users.id', 1, eb.ref('orders.id'))).execute()

    assert.deepEqual(rows, [{ name: 'Alice' }, { name: 'Alice' }])
    assert.deepEqual(scope(events.at(-1)!, 'users', 'unresolved'), 1)
  })

  await t.test('ignores NULL and repeated candidates in a literal IN list', async () => {
    const rows = await users().where(eb => eb('users.id', 'in', [eb.val(1), eb.val(null).$castTo<IntegerId>(), 2, 2]))
      .orderBy('users.id').execute()

    assert.deepEqual(rows, [{ name: 'Alice' }, { name: 'Bob' }])
    assert.deepEqual(scope(events.at(-1)!, 'users', 'predicate'), intervals(['1', '2']))
  })

  await t.test('leaves IN unresolved when the list includes a column reference', async () => {
    const rows = await users().where(eb => eb('users.id', 'in', [eb.ref('users.id'), 2]))
      .orderBy('users.id').execute()

    assert.deepEqual(rows, [{ name: 'Alice' }, { name: 'Bob' }, { name: 'Carol' }])
    assert.deepEqual(events.at(-1)!.tables, [{ table: 'users', miss: 1, rows: 3 }])
  })

  await t.test('leaves a key-to-column comparison unresolved', async () => {
    const rows = await db.selectFrom('users').innerJoin('orders', 'orders.user_id', 'users.id').select('users.name')
      .whereRef('users.id', '<', 'orders.id').execute()

    assert.deepEqual(rows, [{ name: 'Alice' }, { name: 'Alice' }])
    assert.deepEqual(scope(events.at(-1)!, 'users', 'unresolved'), 1)
  })

  await t.test('combines integer predicates without rounding large keys', async () => {
    await db.selectFrom('users').select('name').where(eb => eb.or([
      eb.and([eb('id', '>', 0), eb.between('id', 1, 2)]),
      eb('id', '=', 9007199254740993n),
    ])).execute()

    assert.deepEqual(scope(events.at(-1)!, 'users'), intervals(['1', '2'], ['9007199254740993', '9007199254740993']))
  })

  await t.test('leaves a key inequality with an unsupported operator unresolved', async () => {
    await db.selectFrom('users').select('name').where('id', '!=', 1).execute()
    assert.deepEqual(scope(events.at(-1)!, 'users', 'unresolved'), unknown)
  })

  await t.test('preserves the greatest upper bound of overlapping intervals', async () => {
    await users().where(eb => eb.or([eb.between('users.id', 1, 2), eb.between('users.id', 2, 4)])).execute()
    assert.deepEqual(scope(events.at(-1)!, 'users', 'predicate'), intervals(['1', '4']))
  })

  await t.test('reports all candidates for complementary intervals', async () => {
    await users().where(eb => eb.or([eb('users.id', '<', 2), eb('users.id', '>=', 2)])).execute()
    assert.deepEqual(scope(events.at(-1)!, 'users', 'predicate'), all)
  })

  await t.test('reports all candidates when an OR includes a non-key alternative', async () => {
    const rows = await db.selectFrom('users').select('name')
      .where(eb => eb.or([eb('id', '=', 1), eb('name', '=', 'Bob')])).orderBy('id').execute()

    assert.deepEqual(rows, [{ name: 'Alice' }, { name: 'Bob' }])
    assert.deepEqual(scope(events.at(-1)!, 'users', 'predicate'), all)
  })

  await t.test('leaves OR unresolved when a key alternative is unresolved', async () => {
    const rows = await db.selectFrom('users').select('name')
      .where(eb => eb.or([eb('id', '=', 1), eb('id', '!=', 2)])).orderBy('id').execute()

    assert.deepEqual(rows, [{ name: 'Alice' }, { name: 'Carol' }])
    assert.deepEqual(events.at(-1)!.tables, [{ table: 'users', miss: 1, rows: 2 }])
  })

  await t.test('infers IN candidates when string equality is exact', async () => {
    await db.selectFrom('accounts').select('note').where('code', 'in', ['001', 'a']).execute()
    assert.deepEqual(scope(events.at(-1)!, 'accounts', 'predicate'), { kind: 'ids', ids: ['001', 'a'] })
  })

  await t.test('leaves string equality unresolved when exact equality is disabled', async () => {
    await db.selectFrom('private_accounts').select('note').where('code', '=', 'a').execute()
    assert.deepEqual(scope(events.at(-1)!, 'private_accounts', 'unresolved'), unknown)
  })

  await t.test('reports empty scope when string predicates are disjoint', async () => {
    const rows = await accounts().where('code', '=', '001').where('code', '=', 'a').execute()
    assert.deepEqual(rows, [])
    assert.deepEqual(scope(events.at(-1)!, 'accounts', 'predicate'), { kind: 'empty' })
  })

  await t.test('deduplicates overlapping string candidates', async () => {
    await accounts().where(eb => eb.or([eb('code', '=', '001'), eb('code', 'in', ['001', 'a'])])).execute()
    assert.deepEqual(scope(events.at(-1)!, 'accounts', 'predicate'), { kind: 'ids', ids: ['001', 'a'] })
  })

  await t.test('leaves string ordering unresolved when only exact equality is enabled', async () => {
    const rows = await db.selectFrom('accounts').select('note').where('code', '>', '001').execute()
    assert.deepEqual(rows, [{ note: 'test' }])
    assert.deepEqual(events.at(-1)!.tables, [{ table: 'accounts', miss: 1, rows: 1 }])
  })
})

test('UUID keys', async t => {
  const { db, events } = await fixture(t)

  await t.test('Native UUID predicates', async t => {
    const select = () => db.selectFrom('uuid_items').select('label')

    await t.test('preserves separate native UUID intervals in a disjunction', async () => {
      const rows = await select().where(eb => eb.or([
        eb.between('id', early, next),
        eb('id', '=', later),
      ])).orderBy('id').execute()
      assert.deepEqual(rows.map(row => row.label), ['early', 'next', 'later'])
      assert.deepEqual(scope(events.at(-1)!, 'uuid_items'), intervals([early, next], [later, later]))
    })

    await t.test('adjusts both ends of an exclusive native UUID range', async () => {
      const exclusive = await select().where('id', '>', early).where('id', '<', after).orderBy('id').execute()
      assert.deepEqual(exclusive.map(row => row.label), ['next', 'later'])
      assert.deepEqual(scope(events.at(-1)!, 'uuid_items'), intervals([next, later]))
    })

    await t.test('normalizes upper-case UUID input with braces and no hyphens', async () => {
      await select().where('id', '=', '{' + early.toUpperCase().replaceAll('-', '') + '}').execute()
      assert.deepEqual(scope(events.at(-1)!, 'uuid_items'), intervals([early, early]))
    })

    await t.test('normalizes upper-case UUID input without braces', async () => {
      const rows = await select().where('id', '=', early.toUpperCase()).execute()
      assert.deepEqual(rows, [{ label: 'early' }])
      assert.deepEqual(scope(events.at(-1)!, 'uuid_items', 'predicate'), intervals([early, early]))
    })

    await t.test('records a failed observation and preserves the database error for a malformed UUID', async () => {
      await assert.rejects(select().where('id', '=', 'not-a-uuid').execute(), { code: '22P02' })
      assert.deepEqual(events.at(-1)!.tables, [{ table: 'uuid_items', fails: 1 }])
      assert.equal(events.at(-1)!.run?.status, 'failed')
    })

    await t.test('leaves scope unresolved when a native UUID parameter is NULL', async () => {
      const rows = await select().where(eb => eb('id', '=', eb.val<string | null>(null).$castTo<string>())).execute()
      assert.deepEqual(rows, [])
      assert.deepEqual(events.at(-1)!.tables, [{ table: 'uuid_items', miss: 1 }])
    })

    await t.test('reports empty scope above the largest native UUID', async () => {
      assert.deepEqual(await select().where('id', '>', 'ffffffff-ffff-ffff-ffff-ffffffffffff').execute(), [])
      assert.deepEqual(scope(events.at(-1)!, 'uuid_items'), { kind: 'empty' })
    })

    await t.test('reports empty scope below the smallest native UUID', async () => {
      assert.deepEqual(await select().where('id', '<', '00000000-0000-0000-0000-000000000000').execute(), [])
      assert.deepEqual(scope(events.at(-1)!, 'uuid_items'), { kind: 'empty' })
    })
  })

  await t.test('Hyphenated text UUID predicates', async t => {
    const select = () => db.selectFrom('uuid_text_items').select('label')

    await t.test('discovers a text primary key as a UUID key', async () => {
      const [discovered] = await discoverAuditTables(db, ['uuid_text_items'])
      assert.equal(discovered.keyType, 'uuid')
    })

    await t.test('infers bounds from canonical text UUID literals', async () => {
      const rows = await select().where('id', '>', early).where('id', '<', after).orderBy('id').execute()
      assert.deepEqual(rows.map(row => row.label), ['next', 'later'])
      assert.deepEqual(scope(events.at(-1)!, 'uuid_text_items'), intervals([next, later]))
    })

    await t.test('leaves a noncanonical text UUID comparison unresolved', async () => {
      const noncanonical = await select().where('id', '>', early.toUpperCase()).orderBy('id').execute()
      assert.deepEqual(noncanonical.map(row => row.label), ['early', 'next', 'later', 'after'])
      assert.deepEqual(scope(events.at(-1)!, 'uuid_text_items', 'unresolved'), unknown)
    })
  })

  await t.test('Hex text UUID predicates', async t => {
    const hex = (id: string) => id.replaceAll('-', '')
    const select = () => db.selectFrom('uuid_hex_items').select('label')

    await t.test('discovers a text primary key with the requested hex format', async () => {
      const [table] = await discoverAuditTables(db, ['uuid_hex_items'], { uuidFormat: 'hex' })
      assert.deepEqual(table, { table: 'uuid_hex_items', key: 'id', keyType: 'uuid', uuidFormat: 'hex' })
    })

    await t.test('records exclusive bounds in the stored hex format', async () => {
      const rows = await select().where('id', '>', hex(early)).where('id', '<', hex(after)).orderBy('id').execute()
      assert.deepEqual(rows.map(row => row.label), ['next', 'later'])
      assert.deepEqual(scope(events.at(-1)!, 'uuid_hex_items'), intervals([hex(next), hex(later)]))
    })

    await t.test('records BETWEEN bounds in the stored hex format', async () => {
      await select().where(eb => eb.between('id', hex(early), hex(next))).execute()
      assert.deepEqual(scope(events.at(-1)!, 'uuid_hex_items'), intervals([hex(early), hex(next)]))
    })

    await t.test('leaves IN unresolved when one hex candidate uses upper case', async () => {
      const upper = early.replaceAll('-', '').toUpperCase()
      const lower = next.replaceAll('-', '')
      const rows = await db.selectFrom('uuid_hex_items').select('label').where('id', 'in', [upper, lower]).execute()

      assert.deepEqual(rows, [{ label: 'next' }])
      assert.deepEqual(events.at(-1)!.tables, [{ table: 'uuid_hex_items', miss: 1, rows: 1 }])
    })
  })

  await t.test('ShortUUID results', async t => {
    const select = () => db.selectFrom('short_uuid_items').select('id')
      .where('created_at', '>=', '2026-11-01').where('created_at', '<', '2026-11-03')

    await t.test('records ASCII bounds regardless of result ordering', async () => {
      assert.deepEqual((await select().orderBy('created_at').execute()).map(row => row.id), [shortMax, shortMin])
      assert.deepEqual(events.at(-1)!.tables![0], {
        table: 'short_uuid_items',
        ids: [shortMax, shortMin],
        rows: 2,
        bounds: [shortMin, shortMax],
      })

      assert.deepEqual((await select().orderBy('id').execute()).map(row => row.id), [shortMin, shortMax])

      const caseFoldedOrder = await select().orderBy(eb => eb.fn('lower', ['id'])).execute()
      assert.deepEqual(caseFoldedOrder.map(row => row.id), [shortMax, shortMin])

      assert.deepEqual(events.at(-1)!.tables![0].bounds, [shortMin, shortMax])
    })

    await t.test('marks the returned scope unresolved for an invalid ShortUUID', async () => {
      const rows = await db.selectFrom('short_uuid_items').select('id').where('created_at', '=', '2026-11-03').execute()
      assert.deepEqual(rows, [{ id: 'invalid' }])
      assert.deepEqual(events.at(-1)!.tables, [{
        table: 'short_uuid_items', miss: 1, rows: 1,
      }])
    })
  })
})

test('Table resolution and opaque SQL', async t => {
  const { db, events } = await fixture(t)

  await t.test('attributes a qualified table to its configured schema', async () => {
    await db.selectFrom('audit_demo.things').selectAll().execute()
    assert.deepEqual(scope(events.at(-1)!, 'audit_demo.things'), ['42'])
  })

  await t.test('leaves both schemas unresolved when the table name is unqualified', async () => {
    const result = await db.selectFrom('things').select('id').execute()

    assert.deepEqual(result, [{ id: 43 }])
    assert.deepEqual(events.at(-1)!.tables, [
      { table: 'audit_demo.things', miss: 1, rows: 1 },
      { table: 'public.things', miss: 1, rows: 1 },
    ])
  })

  await t.test('marks known tables in a shadowing CTE as unresolved', async () => {
    await db.with('users', scoped => scoped.selectFrom('users').select('id'))
      .selectFrom('users').selectAll().execute()
    assert.deepEqual(scope(events.at(-1)!, 'users', 'unresolved'), unknown)
  })

  await t.test('records the base table read by a recursive CTE', async () => {
    const rows = await db.withRecursive('counter', cte => cte.selectFrom('audit_demo.things').select('id')
      .unionAll(cte.selectFrom('counter').select(eb => eb('id', '+', 1).as('id')).where('id', '<', 43)))
      .selectFrom('counter').selectAll().orderBy('id').execute()

    assert.deepEqual(rows, [{ id: 42 }, { id: 43 }])
    assert.deepEqual(events.at(-1)!.tables, [{ table: 'audit_demo.things', miss: 1, rows: 2 }])
    assert.equal(events.at(-1)!.opaque, undefined)
  })

  await t.test('records raw SQL as opaque and keeps SQL text and returned values out of the event', async () => {
    const opaque = await sql`select name from users where id = ${1}`.execute(db)
    assert.deepEqual(opaque.rows, [{ name: 'Alice' }])
    assert.ok(events.at(-1)!.opaque)
    assert.equal(events.at(-1)!.tables, undefined)
    assert.doesNotMatch(JSON.stringify(events), /Alice|select name from/i)
  })
})

test('Reads during writes', async t => {
  const { db, events } = await fixture(t)

  await t.test('omits an event for an update without read clauses', async () => {
    const count = events.length
    const result = await db.updateTable('users').set({ name: 'Alice' }).where('id', '=', 1).executeTakeFirst()

    assert.equal(result.numUpdatedRows, 1n)
    assert.equal(events.length, count)
  })

  await t.test('records the table in RETURNING without attributing its returned keys', async () => {
    const rows = await db.updateTable('users').set({ name: 'Alice' }).where('id', '=', 1).returning('id').execute()
    assert.deepEqual(rows, [{ id: 1 }])
    assert.deepEqual(events.at(-1)!.tables, [{ table: 'users', miss: 1, rows: 1 }])
  })

  await t.test('records both source and target tables for UPDATE FROM', async () => {
    const result = await db.updateTable('users').from('orders').set({ name: 'Alice' })
      .whereRef('orders.user_id', '=', 'users.id').executeTakeFirst()

    assert.equal(result.numUpdatedRows, 1n)
    assert.deepEqual(events.at(-1)!.tables, [{ table: 'users', miss: 1 }, { table: 'orders', miss: 1 }])
  })

  await t.test('records both source and target tables for MERGE', async () => {
    const result = await db.mergeInto('users').using('orders', 'orders.id', 'users.id')
      .whenMatched().thenUpdateSet({ name: 'Merged' }).executeTakeFirst()

    assert.equal(result.numChangedRows, 0n)
    assert.deepEqual(events.at(-1)!.tables, [{ table: 'users', miss: 1 }, { table: 'orders', miss: 1 }])
  })

  await t.test('records both source and target tables for DELETE USING', async () => {
    const result = await db.deleteFrom('orders').using('users')
      .where('orders.id', '=', 20).whereRef('orders.user_id', '=', 'users.id').executeTakeFirst()

    assert.equal(result.numDeletedRows, 1n)
    assert.deepEqual(events.at(-1)!.tables, [{ table: 'orders', miss: 1 }, { table: 'users', miss: 1 }])
  })
})

test('Query execution and transactions', async t => {
  const { db, events } = await fixture(t)

  await t.test('records distinct runs for separate executions of the same compiled query', async () => {
    const count = events.length
    const compiled = db.selectFrom('users').select('id').where('id', '=', 1).compile()

    assert.equal(events.length, count)

    await db.executeQuery(compiled)
    await db.executeQuery(compiled)

    assert.notEqual(events.at(-2)!.run!.id, events.at(-1)!.run!.id)
    assert.equal(events.length, count + 2)
  })

  await t.test('records a query under a savepoint and delegates the rollback', async () => {
    const transaction = await db.startTransaction().execute()

    try {
      const saved = await transaction.savepoint('audit_check').execute()
      assert.deepEqual(await saved.selectFrom('users').select('id').where('id', '=', 1).execute(), [{ id: 1 }])
      await saved.rollbackToSavepoint('audit_check').execute()
    } finally {
      await transaction.rollback().execute()
    }

    assert.deepEqual(scope(events.at(-1)!, 'users'), ['1'])
  })

  await t.test('removes a released savepoint from the database transaction', async () => {
    const transaction = await db.startTransaction().execute()

    try {
      const saved = await transaction.savepoint('before_insert').execute()
      await saved.releaseSavepoint('before_insert').execute()
      await assert.rejects(sql`rollback to savepoint before_insert`.execute(transaction), { code: '3B001' })
    } finally {
      await transaction.rollback().execute()
    }
  })

  await t.test('makes a committed write visible to the next query', async () => {
    await db.transaction().execute(async transaction => {
      await transaction.insertInto('users').values({ id: 17, name: 'New user' }).execute()
    })

    assert.deepEqual(await db.selectFrom('users').select('id').where('id', '=', 17).execute(), [{ id: 17 }])
    assert.deepEqual(events.at(-1)!.tables, [{ table: 'users', ids: ['17'], rows: 1 }])
  })
})

test('summarizes returned keys, inferred scopes, and opaque executions in one standard window', async t => {
  const { audit, db, events } = await fixture(t, 'standard')

  t.mock.method(Date, 'now', () => Date.UTC(2026, 0, 1, 12, 1))

  await db.selectFrom('users').select('id').where('id', '=', 2).execute()
  await db.selectFrom('users').select('name').where('id', 'in', [1, 5]).execute()
  await db.selectFrom('users').select('name').where('id', '=', 9007199254740993n).execute()

  const uuidTables = ['uuid_items', 'uuid_text_items'] as const

  async function observeUuidReads (table: typeof uuidTables[number]) {
    await db.selectFrom(table).select('label').where('id', 'in', [early, later]).execute()
    await db.selectFrom(table).select('label').where('id', '<=', early).where('id', '>=', early).execute()
    await db.selectFrom(table).select('label').where('id', '=', after).execute()
    await db.selectFrom(table).select('id').where('id', '=', next).execute()
  }

  await observeUuidReads('uuid_items')
  await observeUuidReads('uuid_text_items')
  await db.selectFrom('short_uuid_items').select('id').where('created_at', '=', '2026-11-01').execute()
  await db.selectFrom('short_uuid_items').select('id').where('created_at', '=', '2026-11-02').execute()

  await sql`select id from users`.execute(db)
  await assert.rejects(sql`select id from missing_table`.execute(db))
  await audit.close()

  assert.equal(events.length, 1)
  assert.equal(events[0].run, undefined)
  assert.equal(events[0].opaque, 2)
  assert.equal(events[0].fails, 1)

  assert.deepEqual(events[0].tables![0], {
    table: 'users',
    ids: ['2'],
    pred: { kind: 'spans', spans: [['1', '9007199254740993']] },
    rows: 3,
  })

  assert.deepEqual(events[0].tables!.slice(1, -1), uuidTables.map(table => ({
    table,
    ids: [next],
    pred: { kind: 'spans', spans: [[early, after]] },
    rows: 5,
  })))

  assert.deepEqual(events[0].tables!.at(-1), {
    table: 'short_uuid_items',
    ids: [shortMax, shortMin],
    bounds: [shortMin, shortMax],
    rows: 2,
  })
})
