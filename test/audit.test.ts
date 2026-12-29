import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { describe, test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { context, trace, ROOT_CONTEXT, type Context, type ContextManager } from '@opentelemetry/api'
import {
  CompiledQuery, DummyDriver, Kysely, PostgresDialect, SelectQueryNode,
  type DatabaseConnection, type Dialect, type Driver, type QueryResult, SelectionNode, SqliteDialect, TableNode, createQueryId, sql,
} from 'kysely'
import { createAudit, type AuditEvent, type AuditOptions } from '../src/index.ts'
import { mssqlTestDialect } from './dialects/mssql.ts'
import { mysqlTestDialect } from './dialects/mysql.ts'

type Item = { id: number | bigint | string; label: string; value: string; deleted: boolean }
type Database = { items: Item; 'app.items': Item }
type Configuration = Partial<AuditOptions> & {
  createDialect?: (driver: Driver) => Dialect
  execute?: (query: CompiledQuery) => Promise<QueryResult<unknown>>
  stream?: (query: CompiledQuery) => AsyncIterableIterator<QueryResult<unknown>>
  session?: Pick<DatabaseConnection, 'cancelQuery' | 'killSession' | 'collectSessionInfo'>
}

const configured: AuditOptions['tables'] = [{ table: 'items', key: 'id', keyType: 'integer' }]
const runNode = promisify(execFile)

function sqliteTestDialect (driver: Driver): SqliteDialect {
  const dialect = new SqliteDialect({ database: () => { throw new Error('Unexpected SQLite open') } })
  dialect.createDriver = () => driver

  return dialect
}

function database (t: TestContext, configuration: Configuration) {
  const events: AuditEvent[] = []
  const audit = createAudit({
    mode: Object.hasOwn(configuration, 'mode') ? configuration.mode : 'detailed',
    tables: configuration.tables ?? configured,
    writeAuditEvent: configuration.writeAuditEvent ?? (event => { events.push(event) }),
    onAuditError: configuration.onAuditError,
  })
  const connection = {
    executeQuery: configuration.execute ?? (async () => ({ rows: [{ id: 7 }] })),
    streamQuery: configuration.stream ?? async function * () {},
    ...configuration.session,
  }
  class TestDriver extends DummyDriver {
    async acquireConnection () { return connection as DatabaseConnection }
    async releaseConnection (value?: DatabaseConnection) { assert.equal(value, connection) }
  }

  const createDialect = configuration.createDialect ?? sqliteTestDialect
  const dialect = createDialect(new TestDriver())
  const db = new Kysely<Database>({ dialect: audit.wrapDialect(dialect) })
  t.after(async () => {
    await db.destroy()
    await audit.close()
  })

  return { db, events, audit }
}

function runAuditOutput (script: string) {
  return runNode(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict'
    import { closeSync } from 'node:fs'
    import { DummyDriver, Kysely, SqliteDialect } from 'kysely'
    import { createAudit } from './src/index.ts'

    async function observe(callbacks) {
      const tables = [{ table: 'items', key: 'id', keyType: 'integer' }]
      const audit = createAudit({ tables, ...callbacks })
      const dialect = new SqliteDialect({ database: () => { throw new Error('Unexpected SQLite open') } })
      const driver = new DummyDriver()
      driver.acquireConnection = async () => ({
        executeQuery: async () => ({ rows: [{ id: 7 }] }),
      })
      dialect.createDriver = () => driver
      const db = new Kysely({ dialect: audit.wrapDialect(dialect) })
      try {
        assert.deepEqual(await db.selectFrom('items').select('id').execute(), [{ id: 7 }])
      } finally {
        await db.destroy()
        await audit.close()
      }
    }

    ${script}
  `], { cwd: new URL('..', import.meta.url) })
}

function atRetentionLimit (t: TestContext, nextId: number) {
  const ids = Array.from({ length: 10_000 }, (_, id) => ({ id }))
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 0, 1, 12, 1) })

  return database(t, {
    mode: 'standard',
    execute: async query => {
      switch (query.parameters[0]) {
        case 'first':
          return { rows: ids.slice(0, 5000) }
        case 'second':
          return { rows: ids.slice(5000) }
        default:
          return { rows: [{ id: nextId }] }
      }
    },
  })
}

describe('Audit configuration', () => {
  test('rejects an empty monitored key name', () => {
    assert.throws(() => createAudit({
      tables: [{ table: 'items', key: '', keyType: 'integer' }],
    }), { name: 'TypeError', message: 'Invalid monitored table or key' })
  })

  test('rejects duplicate audit configuration for the same table', () => {
    assert.throws(() => createAudit({
      tables: [configured[0], { table: 'items', key: 'label', keyType: 'string' }],
    }), { name: 'TypeError', message: 'Duplicate monitored table' })
  })

  test('rejects a text UUID format for a native UUID key', () => {
    assert.throws(() => createAudit({
      // @ts-expect-error Exercise the runtime guard for incompatible UUID options.
      tables: [{ table: 'items', key: 'id', keyType: 'native-uuid', uuidFormat: 'hex' }],
    }), /uuidFormat requires keyType uuid/)
  })

  test('uses standard mode when no mode is supplied', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 0, 1, 12, 1) })
    const defaultMode = database(t, { mode: undefined })
    const explicitMode = database(t, { mode: 'standard' })

    assert.deepEqual(await defaultMode.db.selectFrom('items').select('id').execute(), [{ id: 7 }])
    assert.equal(defaultMode.events.length, 0)
    await defaultMode.audit.close()

    assert.deepEqual(await explicitMode.db.selectFrom('items').select('id').execute(), [{ id: 7 }])
    assert.equal(explicitMode.events.length, 0)
    await explicitMode.audit.close()

    assert.equal(defaultMode.events[0].run, undefined)
    assert.deepEqual(defaultMode.events, explicitMode.events)
  })
})

describe('Read scope attribution', () => {
  test('distinguishes a literal dot in a table name from its schema separator', async t => {
    const tables: AuditOptions['tables'] = [
      { table: 'app.items', key: 'id', keyType: 'integer' },
      { schema: 'app', table: 'items', key: 'id', keyType: 'integer' },
    ]
    const { db, events } = database(t, { tables })
    const query = SelectQueryNode.cloneWithSelections(
      SelectQueryNode.createFrom([TableNode.create('app.items')]),
      [SelectionNode.createSelectAll()]
    )
    await db.executeQuery(db.getExecutor().compileQuery(query, createQueryId()))
    await db.selectFrom('app.items').select('id').execute()

    assert.deepEqual(events.map(event => event.tables![0].table), ['"app.items"', 'app.items'])
  })

  test('infers an integer bound from a quoted MySQL table', async t => {
    const { db, events } = database(t, {
      createDialect: mysqlTestDialect,
      execute: async query => {
        assert.match(query.sql, /`items`/)

        return { rows: [{ label: 'hidden' }] }
      },
    })
    const result = await db.selectFrom('items').select('label').where('id', '>=', 7).execute()

    assert.deepEqual(result, [{ label: 'hidden' }])
    assert.deepEqual(events[0].tables![0].pred, { kind: 'spans', spans: [['7', null]] })
    assert.doesNotMatch(JSON.stringify(events), /hidden|select/)
  })

  test('leaves an unsafe integer equality unresolved in MySQL', async t => {
    const { db, events } = database(t, {
      createDialect: mysqlTestDialect,
      execute: async () => ({ rows: [{ label: 'hidden' }] }),
    })
    await db.selectFrom('items').select('label').where('id', '=', 9007199254740993n).execute()

    assert.deepEqual(events[0].tables, [{ table: 'items', rows: 1, miss: 1 }])
  })

  test('leaves an IN list unresolved when MySQL can round a BIGINT candidate', async t => {
    const { db, events } = database(t, {
      createDialect: mysqlTestDialect,
      execute: async () => ({ rows: [{ label: 'stored value' }] }),
    })
    const rows = await db.selectFrom('items').select('label').where('id', 'in', [1n, 9007199254740993n]).execute()

    assert.deepEqual(rows, [{ label: 'stored value' }])
    assert.deepEqual(events[0].tables, [{ table: 'items', miss: 1, rows: 1 }])
  })

  test('leaves BETWEEN unresolved when MySQL can round its upper BIGINT bound', async t => {
    const { db, events } = database(t, {
      createDialect: mysqlTestDialect,
      execute: async () => ({ rows: [{ label: 'stored value' }] }),
    })
    const rows = await db.selectFrom('items').select('label')
      .where(eb => eb.between('id', 1n, 9007199254740993n)).execute()

    assert.deepEqual(rows, [{ label: 'stored value' }])
    assert.deepEqual(events[0].tables, [{ table: 'items', miss: 1, rows: 1 }])
  })

  test('leaves native UUID predicates unresolved on dialects with different ordering', async t => {
    const { db, events } = database(t, {
      tables: [{ table: 'items', key: 'id', keyType: 'native-uuid' }],
    })
    await db.selectFrom('items').select('label').where('id', '>', '019535d9-3df7-79fb-b466-fa907fa17f90').execute()
    assert.deepEqual(events[0].tables![0].miss, 1)
  })

  test('infers native UUID bounds through a wrapped PostgreSQL dialect', async t => {
    const id = '019535d9-3df7-79fb-b466-fa907fa17f90'
    const { db, events } = database(t, {
      createDialect (driver) {
        const dialect = new PostgresDialect({ pool: () => { throw new Error('Unexpected PostgreSQL open') } })
        dialect.createDriver = () => driver

        return dialect
      },
      tables: [{ table: 'items', key: 'id', keyType: 'native-uuid' }],
      execute: async () => ({ rows: [{ label: 'stored value' }] }),
    })
    await db.selectFrom('items').select('label').where('id', '>=', id).execute()

    assert.deepEqual(events[0].tables, [{ table: 'items', pred: { kind: 'spans', spans: [[id, null]] }, rows: 1 }])
  })

  test('preserves SQL Server BIGINT keys and predicate bounds beyond safe integer precision', async t => {
    const id = 9007199254740993n
    const { db, events } = database(t, {
      createDialect: mssqlTestDialect,
      execute: async query => {
        assert.match(query.sql, /"id" = @1/i)
        assert.deepEqual(query.parameters, [id])

        const row = query.sql.startsWith('select "id"') ? { id: id.toString() } : { label: 'stored value' }

        return { rows: [row] }
      },
    })
    const keys = await db.selectFrom('items').select('id').where('id', '=', id).execute()
    const labels = await db.selectFrom('items').select('label').where('id', '=', id).execute()

    assert.deepEqual(keys, [{ id: '9007199254740993' }])
    assert.deepEqual(labels, [{ label: 'stored value' }])
    assert.deepEqual(events.map(event => event.tables), [
      [{ table: 'items', ids: ['9007199254740993'], rows: 1 }],
      [{ table: 'items', pred: { kind: 'spans', spans: [['9007199254740993']] }, rows: 1 }],
    ])
  })

  test('records returned SQL Server uniqueidentifier keys and leaves their predicate ranges unresolved', async t => {
    const id = '019535d9-3df7-79fb-b466-fa907fa17f90'
    const { db, events } = database(t, {
      createDialect: mssqlTestDialect,
      tables: [{ table: 'items', key: 'id', keyType: 'native-uuid' }],
      execute: async query => {
        const row = query.sql.startsWith('select "id"') ? { id } : { label: 'stored value' }

        return { rows: [row] }
      },
    })
    const keys = await db.selectFrom('items').select('id').where('id', '>=', id).execute()
    const labels = await db.selectFrom('items').select('label').where('id', '>=', id).execute()

    assert.deepEqual(keys, [{ id }])
    assert.deepEqual(labels, [{ label: 'stored value' }])
    assert.deepEqual(events.map(event => event.tables), [
      [{ table: 'items', ids: [id], rows: 1 }],
      [{ table: 'items', rows: 1, miss: 1 }],
    ])
  })

  test('records reads performed by SQL Server OUTPUT as unresolved', async t => {
    const { db, events } = database(t, {
      createDialect: mssqlTestDialect,
      execute: async query => {
        assert.match(query.sql, / output "inserted"\."id" /i)
        assert.deepEqual(query.parameters, ['saved', 7])

        return { rows: [{ id: 7 }] }
      },
    })
    const rows = await db.updateTable('items').set({ label: 'saved' }).where('id', '=', 7).output('inserted.id').execute()

    assert.deepEqual(rows, [{ id: 7 }])
    assert.deepEqual(events[0].tables, [{ table: 'items', miss: 1, rows: 1 }])
  })

  test('falls back to predicate scope when the driver returns a scalar', async t => {
    const { db, events } = database(t, { execute: async () => ({ rows: [7] }) })
    const rows = await db.selectFrom('items').select('id').where('id', '=', 7).execute()

    assert.deepEqual(rows, [7])
    assert.deepEqual(events[0].tables, [{ table: 'items', pred: { kind: 'spans', spans: [['7']] }, rows: 1 }])
  })

  test('uses a second projected key when the driver omits the first alias', async t => {
    const rows = [{ retained: '9007199254740993' }]
    const { db, events } = database(t, { execute: async () => ({ rows }) })
    const result = await db.selectFrom('items').select(['id as omitted', 'id as retained']).execute()

    assert.deepEqual(result, rows)
    assert.deepEqual(events[0].tables, [{ table: 'items', ids: ['9007199254740993'], rows: 1 }])
  })

  test('falls back to the literal predicate when the returned integer is unsafe', async t => {
    const { db, events } = database(t, {
      execute: async () => ({ rows: [{ id: 9007199254740992 }] }),
    })
    const rows = await db.selectFrom('items').select('id').where('id', '=', 9007199254740993n).execute()

    assert.deepEqual(rows, [{ id: 9007199254740992 }])
    assert.deepEqual(events[0].tables, [{
      table: 'items', pred: { kind: 'spans', spans: [['9007199254740993']] }, rows: 1,
    }])
  })

  test('leaves the scope unresolved when a configured text key returns a number', async t => {
    const { db, events } = database(t, {
      tables: [{ table: 'items', key: 'id', keyType: 'string' }],
      execute: async () => ({ rows: [{ id: 7 }] }),
    })
    const rows = await db.selectFrom('items').select('id').where('id', '=', '007').execute()

    assert.deepEqual(rows, [{ id: 7 }])
    assert.deepEqual(events[0].tables, [{ table: 'items', miss: 1, rows: 1 }])
  })
})

describe('Audit event format and delivery', () => {
  test('uses the same compact table fields in standard and detailed mode', async t => {
    const standard = database(t, { mode: 'standard' })
    const detailed = database(t, { mode: 'detailed' })

    await standard.db.selectFrom('items').select('id').execute()
    await standard.audit.close()

    await detailed.db.selectFrom('items').select('id').execute()
    await detailed.audit.close()

    const [summary] = standard.events
    const [execution] = detailed.events
    assert.deepEqual(summary.tables, [{ table: 'items', ids: ['7'], rows: 1 }])
    assert.deepEqual(execution.tables, summary.tables)
    assert.deepEqual(Object.keys(execution).sort(), ['at', 'run', 'tables'])
    assert.equal(Object.hasOwn(summary, 'mode'), false)
    assert.equal(Object.hasOwn(summary, 'run'), false)
    assert.ok(execution.run!.id)
    assert.equal(Object.hasOwn(execution.run!, 'status'), false)
  })

  test('omits the start time when the query ends at the observation time', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1, 12, 1) })
    const { db, events } = database(t, { execute: async () => ({ rows: [] }) })
    await db.selectFrom('items').select('id').execute()

    assert.equal(events[0].at, '2026-01-01T12:01:00.000Z')
    assert.equal(Object.hasOwn(events[0].run!, 'start'), false)
    assert.equal(events[0].tables![0].rows, undefined)
  })

  test('preserves the start time when a query takes longer to finish', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1, 12, 1) })
    const { db, events } = database(t, {
      execute: async () => {
        t.mock.timers.tick(5)

        return { rows: [] }
      },
    })
    await db.selectFrom('items').select('id').execute()

    assert.equal(events[0].at, '2026-01-01T12:01:00.005Z')
    assert.equal(events[0].run!.start, '2026-01-01T12:01:00.000Z')
  })

  test('writes a compact JSON event to stdout by default', async () => {
    const { stdout } = await runAuditOutput('await observe({})')
    const events = stdout.trim().split('\n').map(line => JSON.parse(line))

    assert.equal(events.length, 1)
    assert.equal(events[0].run, undefined)
    assert.deepEqual(events[0].tables![0].ids, ['7'])
  })

  test('writes the default stderr diagnostic when a custom writer fails', async () => {
    const { stderr } = await runAuditOutput(`
      await observe({ writeAuditEvent() { throw new Error('private sink details') } })
    `)

    assert.deepEqual(JSON.parse(stderr), { level: 'error', message: 'Audit logging failed' })
  })

  test('passes stdout failures to a custom asynchronous error handler', async () => {
    await runAuditOutput(`
      closeSync(1)
      const reported = []
      await observe({
        async onAuditError(error) {
          await new Promise(resolve => setImmediate(resolve))
          reported.push(error.code)
        },
      })
      assert.deepEqual(reported, ['EBADF'])
    `)
  })

  test('preserves the query result when the asynchronous writer and error handler fail', async t => {
    const writeError = new Error('async write')
    const handled: unknown[] = []
    const { db, audit } = database(t, {
      writeAuditEvent: () => Promise.reject(writeError),
      onAuditError: async error => {
        handled.push(error)

        throw new Error('error handler')
      },
    })
    assert.deepEqual(await db.selectFrom('items').select('id').execute(), [{ id: 7 }])
    await audit.close()
    assert.deepEqual(handled, [writeError])
  })

  test('preserves the driver error when the synchronous writer and error handler fail', async t => {
    const driverError = new Error('driver')
    const writeError = new Error('sync write')
    const handled: unknown[] = []
    const { db, audit } = database(t, {
      execute: async () => { throw driverError },
      writeAuditEvent: () => { throw writeError },
      onAuditError: async error => {
        handled.push(error)

        throw new Error('error handler')
      },
    })
    await assert.rejects(db.selectFrom('items').select('id').where('id', '=', 1).execute(), error => error === driverError)
    await audit.close()
    assert.deepEqual(handled, [writeError])
  })

  test('delivers an unreadable driver result and reports the audit error', async t => {
    const failure = new Error('driver column could not be decoded')
    const reported: unknown[] = []
    const row = { get id (): number { throw failure } }
    const { db, events, audit } = database(t, {
      execute: async () => ({ rows: [row] }),
      onAuditError: error => { reported.push(error) },
    })

    const [result] = await db.selectFrom('items').select('id').execute()
    assert.equal(result, row)
    await audit.close()
    assert.deepEqual(reported, [failure])
    assert.deepEqual(events, [])
  })
})

describe('Streaming reads', () => {
  test('records each chunk and a successful terminal event when the stream completes', async t => {
    let closed = 0
    const { db, events } = database(t, {
      stream: async function * () {
        try {
          yield { rows: [{ id: 7 }] }
          yield { rows: [{ id: 8 }] }
        } finally {
          closed++
        }
      },
    })
    const rows: Item['id'][] = []

    for await (const row of db.selectFrom('items').select('id').stream(1)) {
      rows.push(row.id)
    }

    assert.deepEqual(rows, [7, 8])
    assert.equal(closed, 1)
    assert.deepEqual(events.map(event => event.run!.status), ['chunk', 'chunk', undefined])
    assert.deepEqual(events[0].tables![0].ids, ['7'])
    assert.deepEqual(events[1].tables![0].ids, ['8'])
    assert.equal(events[2].tables, undefined)
    assert.equal('rows' in events[2] ? events[2].rows : undefined, undefined)
  })

  test('records one successful observation for an empty stream', async t => {
    const { db, events } = database(t, {})
    const iterator = db.selectFrom('items').select('id').stream()

    assert.equal((await iterator.next()).done, true)
    assert.equal(events.length, 1)
    assert.deepEqual(events[0].tables, [{ table: 'items' }])
    assert.equal(events[0].run?.status, undefined)
  })

  test('records a closed event when the stream consumer stops early', async t => {
    let closed = 0
    const { db, events } = database(t, {
      stream: async function * () {
        try {
          yield { rows: [{ id: 7 }] }
          yield { rows: [{ id: 8 }] }
        } finally {
          closed++
        }
      },
    })
    const select = () => db.selectFrom('items').select('id')

    // eslint-disable-next-line no-unreachable-loop -- Exercise iterator cleanup when the consumer breaks.
    for await (const row of select().stream(1)) {
      assert.deepEqual(row, { id: 7 })
      break
    }

    assert.equal(closed, 1)
    assert.deepEqual(events.map(event => event.run!.status), ['chunk', 'closed'])
    assert.equal(events[0].run!.id, events[1].run!.id)
    assert.deepEqual(events[0].tables![0].ids, ['7'])
  })

  test('records a failed event and preserves the driver error after a chunk', async t => {
    const failure = new Error('sensitive driver message')
    let closed = 0
    const { db, events } = database(t, {
      stream: async function * () {
        try {
          yield { rows: [{ id: 7 }] }

          throw failure
        } finally {
          closed++
        }
      },
    })

    await assert.rejects(async () => {
      for await (const row of db.selectFrom('items').select('id').stream(1)) {
        assert.deepEqual(row, { id: 7 })
      }
    }, error => error === failure)

    assert.equal(closed, 1)
    assert.deepEqual(events.map(event => event.run!.status), ['chunk', 'failed'])
    assert.equal(events[0].run!.id, events[1].run!.id)
    assert.deepEqual(events[0].tables![0].ids, ['7'])
    assert.doesNotMatch(JSON.stringify(events), /sensitive driver message/)
  })

  test('assigns distinct run IDs to separate streams of the same query', async t => {
    const { db, events } = database(t, {})
    const select = db.selectFrom('items').select('id')

    assert.equal((await select.stream(1).next()).done, true)
    assert.equal((await select.stream(1).next()).done, true)

    assert.equal(events.length, 2)
    assert.notEqual(events[0].run!.id, events[1].run!.id)
  })

  test('counts an opaque stream once and records its failure at termination', async t => {
    const failure = new Error('backend disconnected')
    const { db, events } = database(t, {
      stream: async function * () {
        yield { rows: [{ id: 7 }] }

        throw failure
      },
    })
    const iterator = db.selectFrom('items').select(sql<number>`id`.as('id')).stream(1)

    assert.deepEqual(await iterator.next(), { done: false, value: { id: 7 } })
    assert.equal(events[0].opaque, 1)
    assert.equal(events[0].run?.status, 'chunk')
    await assert.rejects(iterator.next(), error => error === failure)
    assert.equal(events.length, 2)
    assert.equal(events[1].run?.id, events[0].run?.id)
    assert.equal(events[1].run?.status, 'failed')
    assert.equal(events[1].opaque, undefined)
    assert.equal(events[1].fails, 1)
  })

  test('counts rows and opaque executions once after a standard stream completes', async t => {
    const { db, events, audit } = database(t, {
      mode: 'standard',
      stream: async function * () {
        yield { rows: [{ id: 7 }] }
      },
    })
    const iterator = db.selectFrom('items').select(sql<number>`id`.as('id')).stream(1)

    assert.equal((await iterator.next()).done, false)
    assert.equal((await iterator.next()).done, true)
    await audit.close()

    assert.equal(events.length, 1)
    assert.equal(events[0].opaque, 1)
    assert.deepEqual(events[0].tables, [{ table: 'items', rows: 1, miss: 1 }])
  })
})

describe('Query cancellation', () => {
  test('collects session information on the original connection before cancelling', { timeout: 5000 }, async t => {
    const controller = new AbortController()
    const running = Promise.withResolvers<void>()
    const cancelled = Promise.withResolvers<void>()
    const order: string[] = []
    const execute = async () => {
      order.push('execute')
      running.resolve()
      await cancelled.promise

      return { rows: [] }
    }

    const { db } = database(t, {
      execute,
      session: {
        async collectSessionInfo (this: DatabaseConnection) {
          assert.equal(this.executeQuery, execute)
          order.push('collect')
        },
        async cancelQuery (this: DatabaseConnection) {
          assert.equal(this.executeQuery, execute)
          order.push('cancel')
          cancelled.resolve()
        },
      },
    })

    const query = db.selectFrom('items').select('id').execute({
      signal: controller.signal, inflightQueryAbortStrategy: 'cancel query',
    })
    await running.promise
    const reason = new Error('cancelled by caller')
    controller.abort(reason)

    await assert.rejects(query, error => error === reason)
    await cancelled.promise
    assert.deepEqual(order, ['collect', 'execute', 'cancel'])
  })

  test('delegates session termination to the original connection', { timeout: 5000 }, async t => {
    const controller = new AbortController()
    const running = Promise.withResolvers<void>()
    const killed = Promise.withResolvers<void>()
    const execute = async () => {
      running.resolve()
      await killed.promise

      return { rows: [] }
    }

    const { db } = database(t, {
      execute,
      session: {
        async killSession (this: DatabaseConnection) {
          assert.equal(this.executeQuery, execute)
          killed.resolve()
        },
      },
    })
    const query = db.selectFrom('items').select('id').execute({
      signal: controller.signal, inflightQueryAbortStrategy: 'kill session',
    })
    await running.promise
    const reason = new Error('caller ended the session')
    controller.abort(reason)

    await assert.rejects(query, error => error === reason)
    await killed.promise
  })
})

describe('Standard audit summaries', () => {
  test('flushes standard summaries at UTC quarter hours and skips empty windows', async t => {
    const start = Date.UTC(2026, 0, 1, 12, 14, 59, 900)
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start })
    const { db, events } = database(t, { mode: 'standard' })
    const select = () => db.selectFrom('items')
    await select().select('id').execute()
    await select().select('value').where('id', 'in', [1, 5]).execute()
    await select().select('value').where('id', '!=', 5).execute()
    assert.equal(events.length, 0)

    t.mock.timers.tick(100)
    assert.equal(events.length, 1)
    assert.deepEqual(events[0], {
      at: '2026-01-01T12:00:00.000Z',
      tables: [{
        table: 'items',
        ids: ['7'],
        pred: { kind: 'spans', spans: [['1', '5']] },
        rows: 3,
        miss: 1,
      }],
    })

    t.mock.timers.tick(15 * 60 * 1000)
    assert.equal(events.length, 1)
  })

  test('waits for the wall clock if the flush timer fires early', async t => {
    const end = Date.UTC(2026, 0, 1, 12, 15)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let wallTime = end - 100
    t.mock.method(Date, 'now', () => wallTime)
    const { db, events } = database(t, { mode: 'standard' })
    await db.selectFrom('items').select('id').execute()

    wallTime = end - 50
    t.mock.timers.tick(100)
    assert.deepEqual(events, [])

    wallTime = end
    t.mock.timers.tick(50)
    assert.deepEqual(events, [{
      at: '2026-01-01T12:00:00.000Z', tables: [{ table: 'items', ids: ['7'], rows: 1 }],
    }])
  })

  test('starts a new window when the previous flush timer is delayed', async t => {
    const end = Date.UTC(2026, 0, 1, 12, 15)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let wallTime = end - 100
    t.mock.method(Date, 'now', () => wallTime)
    const { db, events, audit } = database(t, { mode: 'standard' })
    await db.selectFrom('items').select('id').execute()

    wallTime = end + 1
    await db.selectFrom('items').select('id').execute()
    await audit.close()

    assert.deepEqual(events, [
      { at: '2026-01-01T12:00:00.000Z', tables: [{ table: 'items', ids: ['7'], rows: 1 }] },
      { at: '2026-01-01T12:15:00.000Z', end: '2026-01-01T12:15:00.001Z', tables: [{ table: 'items', ids: ['7'], rows: 1 }] },
    ])
  })

  test('marks overflow while retaining evidenced IDs', async t => {
    const rows = Array.from({ length: 10_002 }, (_, id) => ({ id }))
    const { db, events, audit } = database(t, { mode: 'standard', execute: async () => ({ rows }) })
    await db.selectFrom('items').select('id').execute()
    await db.selectFrom('items').select('value').where('id', '=', 10_001).execute()
    await audit.close()
    const summary = events[0].tables![0]
    assert.equal(summary.ids!.length, 10_000)
    assert.equal(summary.ids!.at(-1), '9999')
    assert.equal(summary.rows, 20_004)
    assert.equal(summary.overflow, true)
    assert.equal(summary.miss, 2)
  })

  test('retains a repeated ID without overflowing a full window', async t => {
    const { db, events, audit } = atRetentionLimit(t, 9_999)
    const select = () => db.selectFrom('items').select('id')
    await select().where('label', '=', 'first').execute()
    await select().where('label', '=', 'second').execute()
    await select().where('label', '=', 'follow-up').execute()
    await audit.close()

    const summary = events[0].tables![0]
    assert.equal(summary.ids?.length, 10_000)
    assert.equal(summary.rows, 10_001)
    assert.equal(summary.overflow, undefined)
    assert.equal(summary.miss, undefined)
  })

  test('reports overflow when a new ID arrives in a full window', async t => {
    const { db, events, audit } = atRetentionLimit(t, 10_000)
    const select = () => db.selectFrom('items').select('id')
    await select().where('label', '=', 'first').execute()
    await select().where('label', '=', 'second').execute()
    await select().where('label', '=', 'follow-up').execute()
    await audit.close()

    const summary = events[0].tables![0]
    assert.equal(summary.ids?.length, 10_000)
    assert.equal(summary.ids?.includes('10000'), false)
    assert.equal(summary.rows, 10_001)
    assert.equal(summary.overflow, true)
    assert.equal(summary.miss, 1)
  })

  test('includes IDs beyond the retention limit in ShortUUID bounds', async t => {
    const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
    const first = '1'.repeat(22)
    const last = 'z'.repeat(22)
    const rows = Array.from({ length: 10_000 }, (_, index) => {
      const high = alphabet[Math.floor(index / (58 * 58))]
      const middle = alphabet[Math.floor(index / 58) % 58]
      const low = alphabet[index % 58]

      return { id: '1'.repeat(19) + high + middle + low }
    })
    rows.push({ id: last })
    const { db, events, audit } = database(t, {
      mode: 'standard',
      tables: [{ table: 'items', key: 'id', keyType: 'uuid', uuidFormat: 'short' }],
      execute: async () => ({ rows }),
    })

    await db.selectFrom('items').select('id').where('deleted', '=', false).execute()
    await audit.close()

    const summary = events[0].tables![0]
    assert.equal(summary.ids!.length, 10_000)
    assert.equal(summary.ids!.includes(last), false)
    assert.equal(summary.overflow, true)
    assert.deepEqual(summary.bounds, [first, last])
  })

  test('extends ShortUUID bounds across separately observed batches', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 0, 1, 12, 0) })
    const prefix = '1'.repeat(21)
    const { db, events, audit } = database(t, {
      mode: 'standard',
      tables: [{ table: 'items', key: 'id', keyType: 'uuid', uuidFormat: 'short' }],
      execute: async query => ({ rows: [{ id: prefix + String(query.parameters[0]) }] }),
    })
    const select = () => db.selectFrom('items').select('id')
    await select().where('label', '=', '2').execute()
    await select().where('label', '=', '1').execute()
    await select().where('label', '=', '3').execute()
    await audit.close()

    assert.deepEqual(events[0].tables, [{
      table: 'items', ids: [prefix + '2', prefix + '1', prefix + '3'], bounds: [prefix + '1', prefix + '3'], rows: 3,
    }])
  })

  test('preserves one unbounded end and reports all for two unbounded ends', async t => {
    const start = Date.UTC(2026, 0, 1, 12, 14, 59, 900)
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start })
    const { db, events, audit } = database(t, { mode: 'standard' })
    const select = () => db.selectFrom('items').select('value')

    await select().where('id', '>=', 12).execute()
    await select().where('id', '=', -2).execute()
    t.mock.timers.tick(100)
    assert.deepEqual(events[0].tables![0].pred, { kind: 'spans', spans: [['-2', null]] })

    await select().where('id', '>=', 12).execute()
    await select().where('id', '<', -2).execute()
    await audit.close()
    assert.deepEqual(events[1].tables![0].pred, { kind: 'all' })
  })

  test('distinguishes an empty interval from a single candidate', async t => {
    const start = Date.UTC(2026, 0, 1, 12, 14, 59, 900)
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start })
    const { db, events, audit } = database(t, { mode: 'standard', execute: async () => ({ rows: [] }) })
    const select = () => db.selectFrom('items').select('value')

    await select().where('id', '<', 2).where('id', '>=', 2).execute()
    t.mock.timers.tick(100)
    assert.deepEqual(events[0].tables![0].pred, { kind: 'empty' })

    await select().where('id', '=', 2).execute()
    await audit.close()
    assert.deepEqual(events[1].tables![0].pred, { kind: 'spans', spans: [['2']] })
  })

  test('combines string candidates across executions', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 0, 1, 12, 0) })
    const { db, events, audit } = database(t, {
      mode: 'standard',
      tables: [{ table: 'items', key: 'id', keyType: 'string', exactStringEquality: true }],
      execute: async () => ({ rows: [{ label: 'observed' }] }),
    })
    const select = () => db.selectFrom('items').select('label')
    await select().where('id', '=', '001').execute()
    await select().where('id', 'in', ['001', '002']).execute()
    await audit.close()

    assert.deepEqual(events[0].tables, [{
      table: 'items', pred: { kind: 'ids', ids: ['001', '002'] }, rows: 2,
    }])
  })
})

describe('Closing the audit', () => {
  test('flushes a partial standard window once when close is called concurrently', async t => {
    const start = Date.UTC(2026, 0, 1, 12, 30)
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start })
    const { db, events, audit } = database(t, { mode: 'standard' })
    await db.selectFrom('items').select('value').execute()
    await db.executeQuery(CompiledQuery.raw('select hidden()'))
    t.mock.timers.tick(50)
    await Promise.all([audit.close(), audit.close()])
    assert.equal(events.length, 1)
    assert.equal(events[0].at, '2026-01-01T12:30:00.000Z')
    assert.equal('end' in events[0] ? events[0].end : undefined, '2026-01-01T12:30:00.050Z')
    assert.equal(events[0].opaque, 1)
    assert.deepEqual(events[0].tables![0].pred, { kind: 'all' })
  })

  test('prevents a new window when the writer closes the audit during rollover', async t => {
    const end = Date.UTC(2026, 0, 1, 12, 15)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let wallTime = end - 100
    t.mock.method(Date, 'now', () => wallTime)
    const written: AuditEvent[] = []
    const { db, audit } = database(t, {
      mode: 'standard',
      writeAuditEvent (event) {
        written.push(event)
        audit.close()
      },
    })
    await db.selectFrom('items').select('id').execute()

    wallTime = end + 1
    assert.deepEqual(await db.selectFrom('items').select('id').execute(), [{ id: 7 }])
    await audit.close()

    assert.deepEqual(written, [{
      at: '2026-01-01T12:00:00.000Z', tables: [{ table: 'items', ids: ['7'], rows: 1 }],
    }])
  })

  test('preserves an in-flight query result when the audit closes', async t => {
    const running = Promise.withResolvers<void>()
    const result = Promise.withResolvers<QueryResult<unknown>>()
    const { db, events, audit } = database(t, {
      execute: async () => {
        running.resolve()

        return result.promise
      },
    })

    const query = db.selectFrom('items').select('id').execute()
    await running.promise
    await audit.close()
    result.resolve({ rows: [{ id: 7 }] })

    assert.deepEqual(await query, [{ id: 7 }])
    assert.deepEqual(events, [])
  })

  test('preserves results for queries that start after audit close', async t => {
    const { db, events, audit } = database(t, {})
    await audit.close()

    assert.deepEqual(await db.selectFrom('items').select('id').execute(), [{ id: 7 }])
    assert.deepEqual(events, [])
  })
})

describe('OpenTelemetry trace correlation', () => {
  test('keeps trace IDs with their concurrent requests', { timeout: 5000 }, async t => {
    const local = new AsyncLocalStorage<Context>()
    const manager: ContextManager = {
      active: () => local.getStore() ?? ROOT_CONTEXT,
      with: (ctx, callback, self, ...args) => local.run(ctx, () => callback.apply(self, args)),
      bind (ctx, target) {
        if (typeof target === 'function') {
          return function (this: unknown, ...args: unknown[]) {
            return local.run(ctx, () => Reflect.apply(target, this, args))
          } as typeof target
        }

        return target
      },
      enable () { return this },
      disable () {
        local.disable()

        return this
      },
    }
    assert.ok(context.setGlobalContextManager(manager))
    t.after(() => context.disable())

    const firstCanReturn = Promise.withResolvers<void>()
    const firstHasStarted = Promise.withResolvers<void>()
    const { db, events } = database(t, {
      createDialect: mysqlTestDialect,
      execute: async query => {
        const id = query.parameters[0]

        if (id === 1) {
          firstHasStarted.resolve()
          await firstCanReturn.promise
        }

        return { rows: [{ id }] }
      },
    })
    const traceIds = ['1'.repeat(32), '2'.repeat(32)]
    const query = (index: number) => {
      const ctx = trace.setSpanContext(ROOT_CONTEXT, { traceId: traceIds[index], spanId: 'f'.repeat(16), traceFlags: 0 })

      return context.with(ctx, () => db.selectFrom('items').select('id').where('id', '=', index + 1).execute())
    }

    const first = query(0)
    try {
      await firstHasStarted.promise
      await query(1)
    } finally {
      firstCanReturn.resolve()
      await first
    }

    assert.deepEqual(events.map(event => [event.tables![0].ids![0], event.run!.trace]), [
      ['2', traceIds[1]], ['1', traceIds[0]],
    ])
  })

  test('omits the trace ID when the active span is invalid', async t => {
    const { db, events } = database(t, {})
    const span = trace.wrapSpanContext({ traceId: '0'.repeat(32), spanId: '0'.repeat(16), traceFlags: 0 })
    t.mock.method(trace, 'getActiveSpan', () => span)

    assert.deepEqual(await db.selectFrom('items').select('id').execute(), [{ id: 7 }])
    assert.equal(events[0].run?.trace, undefined)
  })

  test('reports a trace provider failure while the query succeeds', async t => {
    const failure = new Error('trace provider unavailable')
    const reported: unknown[] = []
    const { db, events, audit } = database(t, { onAuditError: error => { reported.push(error) } })
    t.mock.method(trace, 'getActiveSpan', () => { throw failure })

    assert.deepEqual(await db.selectFrom('items').select('id').execute(), [{ id: 7 }])
    await audit.close()

    assert.deepEqual(reported, [failure])
    assert.equal(events[0].run?.trace, undefined)
  })

  test('writes a detailed event without a trace ID when the OpenTelemetry peer is absent', async () => {
    const { stdout } = await runNode(process.execPath, ['--input-type=module', '--eval', `
      import { registerHooks } from 'node:module'
      import { CompiledQuery, Kysely, SqliteDialect, DummyDriver } from 'kysely'
      import { createAudit } from './src/index.ts'

      const hooks = registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === '@opentelemetry/api') {
            throw Object.assign(new Error('OpenTelemetry API is not installed'), { code: 'MODULE_NOT_FOUND' })
          }

          return nextResolve(specifier, context)
        },
      })
      const audit = createAudit({ mode: 'detailed', tables: [] })
      hooks.deregister()

      const dialect = new SqliteDialect({ database: () => { throw new Error('Unexpected SQLite open') } })
      dialect.createDriver = () => new DummyDriver()
      const db = new Kysely({ dialect: audit.wrapDialect(dialect) })
      try {
        await db.executeQuery(CompiledQuery.raw('select 1'))
      } finally {
        await db.destroy()
        await audit.close()
      }
    `], { cwd: new URL('..', import.meta.url) })

    const event = JSON.parse(stdout)
    assert.equal(event.opaque, 1)
    assert.equal(event.run.trace, undefined)
  })

  test('propagates the original error when the OpenTelemetry module fails to load', async () => {
    await runNode(process.execPath, ['--input-type=module', '--eval', `
      import assert from 'node:assert/strict'
      import { registerHooks } from 'node:module'
      import { createAudit } from './src/index.ts'

      const failure = new SyntaxError('OpenTelemetry could not be loaded')
      const hooks = registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === '@opentelemetry/api') {
            throw failure
          }

          return nextResolve(specifier, context)
        },
      })

      try {
        assert.throws(() => createAudit({ mode: 'detailed', tables: [] }), error => error === failure)
      } finally {
        hooks.deregister()
      }
    `], { cwd: new URL('..', import.meta.url) })
  })
})
