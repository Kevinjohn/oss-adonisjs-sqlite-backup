import { InvalidArgumentsException, RuntimeException } from '@adonisjs/core/exceptions'
import { test } from '@japa/runner'
import { errors, OperatorDatabase, type NativeDatabase } from '../index.ts'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Database } from '@adonisjs/lucid/database'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import { EventEmitter } from 'node:events'
import { performance } from 'node:perf_hooks'
import { createBundle, verifyBundle } from '../src/bundles.ts'
import { prepareDirectory } from '../src/directory.ts'
import { openDatabase } from '../src/native.ts'
import { countItems, makeLiveDatabase, createTemporaryRoot } from './helpers.ts'

function configured(config: unknown) {
  return {
    primaryConnectionName: 'sqlite',
    getRawConnection: () => (config ? { config } : undefined),
  } as unknown as Database
}

const sqlite = (filename: string, max = 1) => ({
  client: 'better-sqlite3',
  connection: { filename },
  pool: { max },
})

test.group('OperatorDatabase.databasePath', (group) => {
  let root: string
  group.each.setup(() => {
    const temp = createTemporaryRoot()
    root = temp.root
    return temp.cleanup
  })

  test('returns the file of a single-connection better-sqlite3 pool', ({ assert }) => {
    const live = join(root, 'live.db')
    openDatabase(live).close()
    assert.equal(new OperatorDatabase(configured(sqlite(live))).databasePath(true), live)
    assert.equal(new OperatorDatabase(configured(sqlite(` ${live} `))).databasePath(true), live)
  })

  test('refuses without the operator confirmation, before reading any configuration', ({
    assert,
  }) => {
    const unreadable = { primaryConnectionName: 'sqlite' } as unknown as Database
    assert.throws(
      () => new OperatorDatabase(unreadable).databasePath(false),
      InvalidArgumentsException,
      'Refusing without --confirm-server-stopped'
    )
  })

  test('refuses another client, a larger pool or a missing connection', ({ assert }) => {
    const live = join(root, 'live.db')
    openDatabase(live).close()
    for (const config of [
      { ...sqlite(live), client: 'pg' },
      sqlite(live, 2),
      { client: 'better-sqlite3', connection: { filename: live } },
      undefined,
    ]) {
      assert.throws(
        () => new OperatorDatabase(configured(config)).databasePath(true),
        'Operator commands require the configured single-connection SQLite pool'
      )
    }
  })

  test('refuses an in-memory, missing or non-file database', ({ assert }) => {
    mkdirSync(join(root, 'directory.db'))
    for (const filename of [
      ':memory:',
      ' :memory: ',
      ' ',
      join(root, 'missing.db'),
      join(root, 'directory.db'),
      'file:memory.db',
    ]) {
      assert.throws(
        () => new OperatorDatabase(configured(sqlite(filename))).databasePath(true),
        errors.E_BACKUP_SOURCE,
        'Operator commands require an existing on-disk database'
      )
    }
    assert.throws(
      () =>
        new OperatorDatabase(
          configured({ ...sqlite(join(root, 'live.db')), connection: { filename: 7 } })
        ).databasePath(true),
      'Operator commands require an existing on-disk database'
    )
  })
})

const logger = new Proxy({}, { get: () => () => {} })
function lucid(path: string, pool: Record<string, unknown> = {}) {
  return new Database(
    {
      connection: 'sqlite',
      connections: {
        sqlite: {
          client: 'better-sqlite3',
          connection: { filename: path },
          pool: { min: 0, max: 1, ...pool },
        },
      },
    },
    logger as never,
    Object.assign(new EventEmitter(), { hasListeners: () => false }) as never
  )
}

function replica(db: Database) {
  const manager = db.manager as unknown as {
    add(name: string, config: unknown): void
    closeAll(): Promise<void>
    connections: Map<string, { connection?: unknown }>
  }
  manager.add('replica', {
    client: 'pg',
    connection: { host: '127.0.0.1', database: 'unused' },
    replicas: {
      write: { connection: { host: '127.0.0.1', database: 'unused' } },
      read: { connection: [{ host: '127.0.0.1', database: 'unused' }] },
    },
  })
  db.connection('replica')
  const connection = manager.connections.get('replica')?.connection as {
    client: { destroy(): Promise<void>; client: { pool: EventEmitter } }
    readClient: { destroy(): Promise<void>; client: { pool: EventEmitter } }
    ready: boolean
    listenerCount(event: string): number
    emit(event: string, ...args: unknown[]): boolean
  }
  return { manager, connection }
}

function confirmedOperator(db: Database) {
  const operator = new OperatorDatabase(db)
  operator.databasePath(true)
  return operator
}

test.group('OperatorDatabase.run', (group) => {
  let root: string
  group.each.setup(() => {
    const temp = createTemporaryRoot()
    root = temp.root
    return temp.cleanup
  })

  test('requires a completed confirmation on the instance before opening any connection', async ({
    assert,
  }) => {
    const live = join(root, 'diana-prince.db')
    const db = lucid(live)
    const operator = new OperatorDatabase(db)
    assert.throws(() => operator.databasePath(true), errors.E_BACKUP_SOURCE)
    openDatabase(live).close()
    try {
      await assert.rejects(() => operator.run(async () => 'entered'), /databasePath\(true\)/)
      assert.isFalse(db.manager.isConnected(db.primaryConnectionName))
      confirmedOperator(db)
      await assert.rejects(() => operator.run(async () => 'entered'), /databasePath\(true\)/)
      operator.databasePath(true)
      assert.equal(await operator.run(async () => 'confirmed'), 'confirmed')
    } finally {
      await db.manager.closeAll()
    }
  })

  test('consumes the confirmation once a run holds the lock', async ({ assert }) => {
    const live = join(root, 'live.db')
    openDatabase(live).close()
    const db = lucid(live)
    const operator = confirmedOperator(db)
    assert.equal(await operator.run(async () => 'first'), 'first')
    await assert.rejects(
      () => operator.run(async () => assert.fail('entered')),
      InvalidArgumentsException,
      /databasePath\(true\)/
    )
    assert.isFalse(db.manager.isConnected(db.primaryConnectionName))
    operator.databasePath(true)
    assert.equal(await operator.run(async () => 'second'), 'second')
  })

  test('pins the Lucid handle across ordinary queries and transactions', async ({ assert }) => {
    const live = join(root, 'live.db')
    const seed = openDatabase(live)
    seed.exec('CREATE TABLE heroes (name TEXT)')
    seed.close()
    const db = lucid(live)
    const result = await confirmedOperator(db).run(async (handle) => {
      handle.exec("CREATE TEMP TABLE marker (value TEXT); INSERT INTO marker VALUES ('pinned')")
      const other = openDatabase(live, { timeout: 0 })
      try {
        assert.throws(() => other.prepare('SELECT name FROM heroes').all(), /locked/)
      } finally {
        other.close()
      }
      const marker = await db.rawQuery('SELECT value FROM marker')
      assert.equal(marker[0].value, 'pinned')
      await db.table('heroes').insert({ name: 'kept' })
      const trx = await db.transaction()
      await trx.table('heroes').insert({ name: 'rolled back' })
      await trx.rollback()
      return 'done'
    })
    assert.equal(result, 'done')
    const reopened = openDatabase(live)
    assert.deepEqual(reopened.prepare('SELECT name FROM heroes').all(), [{ name: 'kept' }])
    reopened.close()
  })

  test('creates a bundle from the pinned Lucid handle and releases it after cleanup', async ({
    assert,
  }) => {
    const live = join(root, 'live.db')
    const directory = join(root, 'bundles')
    makeLiveDatabase(live).close()
    prepareDirectory(directory)
    const db = lucid(live)
    let borrowed!: ReturnType<typeof openDatabase>
    const result = await confirmedOperator(db).run(async (handle) => {
      borrowed = handle as typeof borrowed
      const other = openDatabase(live, { timeout: 0 })
      try {
        assert.throws(() => other.prepare('SELECT count(*) FROM items').get(), /locked/)
      } finally {
        other.close()
      }

      const bundle = await createBundle({ source: { database: handle }, directory })
      assert.isTrue((borrowed as typeof borrowed & { open: boolean }).open)
      assert.equal(countItems(join(bundle.path, 'db.sqlite')), 200)
      assert.equal(verifyBundle(directory, bundle.name).name, bundle.name)
      assert.deepEqual(handle.prepare('SELECT count(*) AS n FROM items').get(), { n: 200 })
      return bundle
    })

    assert.equal(result.name, verifyBundle(directory).name)
    assert.isFalse((borrowed as typeof borrowed & { open: boolean }).open)
    const reopened = openDatabase(live)
    try {
      reopened.exec('BEGIN EXCLUSIVE; ROLLBACK')
      assert.equal(
        (reopened.prepare('SELECT count(*) AS n FROM items').get() as { n: number }).n,
        200
      )
    } finally {
      reopened.close()
    }
  })

  test('reports only genuine external contention as stopped-server advice', async ({ assert }) => {
    const live = join(root, 'live.db')
    const holder = openDatabase(live)
    holder.exec('CREATE TABLE heroes (name TEXT); BEGIN IMMEDIATE')
    const db = lucid(live)
    const { connection } = replica(db)
    const operator = confirmedOperator(db)
    try {
      await assert.rejects(
        () => operator.run(async () => assert.fail('entered')),
        errors.E_BACKUP_LOCKED,
        /Another process holds/
      )
      assert.isTrue(connection.ready)
      assert.isTrue(db.manager.isConnected('replica'))
      assert.isTrue(db.manager.isConnected(db.primaryConnectionName))
      holder.exec('ROLLBACK')
      assert.equal(await operator.run(async () => 'retried'), 'retried')
    } finally {
      holder.close()
      await db.manager.closeAll()
    }
    const idle = openDatabase(live)
    const next = lucid(live)
    try {
      assert.equal(await confirmedOperator(next).run(async () => 'entered'), 'entered')
    } finally {
      idle.close()
    }
  })

  test('retains the original lease across the owning pool reaper', async ({ assert }) => {
    const live = join(root, 'live.db')
    openDatabase(live).close()
    const db = lucid(live, { idleTimeoutMillis: 1, reapIntervalMillis: 1000 })
    const owner = db.connection().getWriteClient().client.pool as unknown as {
      used: unknown[]
      check(): void
    }
    await confirmedOperator(db).run(async (handle) => {
      const client = db.connection().getWriteClient().client as unknown as {
        pool: { used: unknown[]; check(): void }
      }
      assert.lengthOf(owner.used, 1)
      handle.exec("CREATE TEMP TABLE marker (value TEXT); INSERT INTO marker VALUES ('same')")
      const before = await db.rawQuery('SELECT value FROM marker')
      assert.equal(before[0].value, 'same')
      const loan = client.pool as typeof client.pool & { free: Array<{ timestamp: number }> }
      assert.lengthOf(loan.free, 1)
      loan.free[0].timestamp = Date.now() - 60_000
      loan.check()
      owner.check()
      assert.isTrue((handle as typeof handle & { open: boolean }).open)
      const query = await db.rawQuery('SELECT value FROM marker')
      assert.equal(query[0].value, 'same')
      assert.notEqual(client.pool, owner)
    })
  })

  test('keeps the same handle after its configured lifetime expires', async ({ assert }) => {
    const live = join(root, 'live.db')
    openDatabase(live).close()
    const db = lucid(live, { maxConnectionLifetimeMillis: 50 })
    await confirmedOperator(db).run(async (handle) => {
      handle.exec("CREATE TEMP TABLE marker (value TEXT); INSERT INTO marker VALUES ('same')")
      ;(handle as typeof handle & { __knexLifetimeLimit: number }).__knexLifetimeLimit =
        performance.now() - 1
      assert.isBelow(
        (handle as typeof handle & { __knexLifetimeLimit: number }).__knexLifetimeLimit,
        performance.now()
      )
      const rows = await db.rawQuery('SELECT value FROM marker')
      assert.equal(rows[0].value, 'same')
      assert.isTrue((handle as typeof handle & { open: boolean }).open)
    })
  })

  test('queues a write behind a transaction without joining its rollback', async ({ assert }) => {
    const live = join(root, 'live.db')
    const seed = openDatabase(live)
    seed.exec('CREATE TABLE heroes (name TEXT)')
    seed.close()
    const db = lucid(live)
    await confirmedOperator(db).run(async () => {
      const trx = await db.transaction()
      await trx.table('heroes').insert({ name: 'rolled back' })
      const client = db.connection().getWriteClient().client as unknown as {
        pool: {
          on(event: string, listener: () => void): void
          removeListener(event: string, listener: () => void): void
        }
      }
      let requested!: () => void
      const demand = new Promise<void>((resolve) => {
        requested = resolve
      })
      client.pool.on('acquireRequest', requested)
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const queued = Promise.resolve(db.table('heroes').insert({ name: 'kept' }))
        await Promise.race([
          demand,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Queued acquisition did not start')), 1000)
          }),
        ])
        await trx.rollback()
        await queued
      } finally {
        if (timer) clearTimeout(timer)
        client.pool.removeListener('acquireRequest', requested)
        if (!trx.isCompleted) await trx.rollback()
      }
    })
    const reopened = openDatabase(live)
    assert.deepEqual(reopened.prepare('SELECT name FROM heroes').all(), [{ name: 'kept' }])
    reopened.close()
  })

  // Without the teardown release run() never settles: the short timeout fails the test, and the
  // cleanup rolls back the abandoned transaction so the hung teardown finishes and the run exits.
  test('rolls back a transaction left open by a throwing callback and reports it after the work error', async ({
    assert,
    cleanup,
  }) => {
    const live = join(root, 'live.db')
    const seed = openDatabase(live)
    seed.exec('CREATE TABLE heroes (name TEXT)')
    seed.close()
    const db = lucid(live)
    const work = new Error('bad row')
    let handle!: ReturnType<typeof openDatabase>
    let trx: TransactionClientContract | undefined
    let settled = false
    cleanup(async () => {
      if (!settled) await trx?.rollback()
    })
    try {
      await confirmedOperator(db).run(async (borrowed) => {
        handle = borrowed as typeof handle
        trx = await db.transaction()
        await trx.table('heroes').insert({ name: 'abandoned' })
        throw work
      })
      assert.fail('Expected the work failure and the open transaction')
    } catch (error) {
      assert.instanceOf(error, AggregateError)
      const failures = (error as AggregateError).errors
      assert.lengthOf(failures, 2)
      assert.equal(failures[0], work)
      assert.instanceOf(failures[1], RuntimeException)
      assert.equal(
        (failures[1] as Error).message,
        'Operator callback left a transaction open; it was rolled back'
      )
    } finally {
      settled = true
    }
    assert.isFalse((handle as typeof handle & { open: boolean }).open)
    const reopened = openDatabase(live)
    assert.deepEqual(reopened.prepare('SELECT name FROM heroes').all(), [])
    reopened.close()
    assert.equal(await confirmedOperator(lucid(live)).run(async () => 'reused'), 'reused')
  }).timeout(2000)

  test('rolls back a transaction left open by a returning callback and reports it alone', async ({
    assert,
    cleanup,
  }) => {
    const live = join(root, 'live.db')
    const seed = openDatabase(live)
    seed.exec('CREATE TABLE heroes (name TEXT)')
    seed.close()
    const db = lucid(live)
    let trx: TransactionClientContract | undefined
    let settled = false
    cleanup(async () => {
      if (!settled) await trx?.rollback()
    })
    try {
      await assert.rejects(
        () =>
          confirmedOperator(db).run(async () => {
            trx = await db.transaction()
            await trx.table('heroes').insert({ name: 'abandoned' })
            return 'returned'
          }),
        RuntimeException,
        'Operator callback left a transaction open; it was rolled back'
      )
    } finally {
      settled = true
    }
    const reopened = openDatabase(live)
    assert.deepEqual(reopened.prepare('SELECT name FROM heroes').all(), [])
    reopened.close()
  }).timeout(2000)

  test('rolls back and reports a transaction begun on the native handle and left open', async ({
    assert,
  }) => {
    const live = join(root, 'live.db')
    const seed = openDatabase(live)
    seed.exec('CREATE TABLE heroes (name TEXT)')
    seed.close()
    await assert.rejects(
      () =>
        confirmedOperator(lucid(live)).run(async (connection) => {
          connection.exec("BEGIN; INSERT INTO heroes VALUES ('abandoned')")
          return 'returned'
        }),
      RuntimeException,
      'Operator callback left a transaction open; it was rolled back'
    )
    const reopened = openDatabase(live)
    assert.deepEqual(reopened.prepare('SELECT name FROM heroes').all(), [])
    reopened.close()
  })

  test('surfaces real Lucid disconnect errors and closes the native handle', async ({ assert }) => {
    const live = join(root, 'live.db')
    openDatabase(live).close()
    const db = lucid(live)
    const failure = new Error('destroy rejected')
    let handle!: ReturnType<typeof openDatabase>
    const knex = db.connection().getWriteClient().client as unknown as { destroy(): Promise<void> }
    const original = knex.destroy.bind(knex)
    try {
      await confirmedOperator(db).run(async (borrowed) => {
        handle = borrowed as typeof handle
        knex.destroy = async () => {
          throw failure
        }
      })
      assert.fail('Expected the destroy failure')
    } catch (error) {
      assert.equal(error, failure)
      assert.isFalse((handle as typeof handle & { open: boolean }).open)
    } finally {
      knex.destroy = original
      await original()
    }
  })

  test('waits for a lent handle still in use outside a transaction and keeps its write', async ({
    assert,
  }) => {
    const live = join(root, 'live.db')
    const seed = openDatabase(live)
    seed.exec('CREATE TABLE heroes (name TEXT)')
    seed.close()
    const db = lucid(live)
    const knex = db.connection().getWriteClient().client as unknown as {
      pool: { release(handle: unknown): boolean }
      acquireConnection(): Promise<ReturnType<typeof openDatabase>>
    }
    let released!: Promise<boolean>
    const result = await confirmedOperator(db).run(async () => {
      const loan = knex.pool
      const lent = await knex.acquireConnection()
      lent.prepare("INSERT INTO heroes VALUES ('committed')").run()
      released = new Promise((resolve) => {
        setTimeout(() => resolve(loan.release(lent)), 20)
      })
      return 'ok'
    })
    assert.isTrue(await released)
    assert.equal(result, 'ok')
    const reopened = openDatabase(live)
    assert.deepEqual(reopened.prepare('SELECT name FROM heroes').all(), [{ name: 'committed' }])
    reopened.close()
  }).timeout(2000)

  test('restores an inherited Knex destroy and keeps the work error', async ({ assert }) => {
    const live = join(root, 'live.db')
    openDatabase(live).close()
    const db = lucid(live)
    const knex = db.connection().getWriteClient() as unknown as { destroy(): Promise<void> }
    const own = Object.getOwnPropertyDescriptor(knex, 'destroy')!
    Reflect.deleteProperty(knex, 'destroy')
    Object.setPrototypeOf(knex, Object.create(Object.getPrototypeOf(knex), { destroy: own }))
    const work = new Error('work failed')
    let handle!: ReturnType<typeof openDatabase>
    try {
      await confirmedOperator(db).run(async (borrowed) => {
        handle = borrowed as typeof handle
        throw work
      })
      assert.fail('Expected the work failure')
    } catch (error) {
      assert.equal(error, work)
    }
    assert.isFalse(Object.hasOwn(knex, 'destroy'))
    assert.equal(knex.destroy, own.value)
    assert.isFalse((handle as typeof handle & { open: boolean }).open)
  })

  test('does not replace a handle rejected by the configured validator', async ({ assert }) => {
    const live = join(root, 'live.db')
    const seed = openDatabase(live)
    seed.exec('CREATE TABLE heroes (name TEXT)')
    seed.close()
    let allowed = true
    let afterCreate = 0
    const db = lucid(live, {
      validate: () => allowed,
      afterCreate: (_handle: unknown, done: () => void) => {
        afterCreate++
        done()
      },
    })
    await confirmedOperator(db).run(async () => {
      allowed = false
      await assert.rejects(
        () => db.table('heroes').insert({ name: 'forbidden' }),
        /no longer available/
      )
      const other = openDatabase(live, { timeout: 0 })
      try {
        assert.throws(() => other.prepare('SELECT name FROM heroes').all(), /locked/)
      } finally {
        other.close()
      }
    })
    assert.equal(afterCreate, 1)
    const reopened = openDatabase(live)
    assert.deepEqual(reopened.prepare('SELECT name FROM heroes').all(), [])
    reopened.close()
  })

  test('preserves the cause of a throwing validator', async ({ assert }) => {
    const live = join(root, 'live.db')
    const seed = openDatabase(live)
    seed.exec('CREATE TABLE heroes (name TEXT)')
    seed.close()
    const sentinel = new Error('validator failed')
    let reject = false
    let created = 0
    const db = lucid(live, {
      validate: () => {
        if (reject) throw sentinel
        return true
      },
      afterCreate: (_handle: unknown, done: () => void) => {
        created++
        done()
      },
    })
    await confirmedOperator(db).run(async () => {
      reject = true
      try {
        await db.table('heroes').insert({ name: 'forbidden' })
        assert.fail('Expected validation failure')
      } catch (error) {
        assert.equal((error as Error).cause, sentinel)
      }
      const other = openDatabase(live, { timeout: 0 })
      try {
        assert.throws(() => other.prepare('SELECT name FROM heroes').all(), /locked/)
      } finally {
        other.close()
      }
    })
    assert.equal(created, 1)
    const reopened = openDatabase(live)
    assert.deepEqual(reopened.prepare('SELECT name FROM heroes').all(), [])
    reopened.close()
  })

  test('captures a secondary replica read shutdown rejection after write completion', async ({
    assert,
  }) => {
    const live = join(root, 'live.db')
    openDatabase(live).close()
    const db = lucid(live)
    const { connection } = replica(db)
    const read = connection.readClient
    const write = connection.client
    const readDestroy = read.destroy.bind(read)
    const readDestroyProperty = Object.getOwnPropertyDescriptor(read, 'destroy')!
    let writeCompleted = false
    write.client.pool.on('poolDestroySuccess', () => {
      writeCompleted = true
    })
    const sentinel = new Error('read destroy failed')
    Object.defineProperty(read, 'destroy', {
      configurable: true,
      value: async () => {
        throw sentinel
      },
    })
    try {
      await confirmedOperator(db).run(async () => 'done')
      assert.fail('Expected read shutdown failure')
    } catch (error) {
      assert.equal(error, sentinel)
      assert.isTrue(writeCompleted)
      assert.isTrue(connection.ready)
      assert.equal(connection.listenerCount('disconnect:error'), 0)
    } finally {
      Object.defineProperty(read, 'destroy', readDestroyProperty)
      await readDestroy()
    }
  })

  test('reports a secondary replica pool left alive by silent shutdown', async ({ assert }) => {
    const live = join(root, 'live.db')
    openDatabase(live).close()
    const db = lucid(live)
    const { connection } = replica(db)
    const read = connection.readClient
    const readDestroy = read.destroy.bind(read)
    const readDestroyProperty = Object.getOwnPropertyDescriptor(read, 'destroy')!
    let writeCompleted = false
    connection.client.client.pool.on('poolDestroySuccess', () => {
      writeCompleted = true
    })
    Object.defineProperty(read, 'destroy', { configurable: true, value: async () => {} })
    try {
      await assert.rejects(
        () => confirmedOperator(db).run(async () => 'done'),
        errors.E_BACKUP_OPERATOR_CLEANUP,
        /replica.*read/
      )
      assert.isTrue(writeCompleted)
      assert.isTrue(connection.ready)
      assert.equal(connection.listenerCount('disconnect:error'), 0)
    } finally {
      Object.defineProperty(read, 'destroy', readDestroyProperty)
      await readDestroy()
    }
  })

  test('reports a silent write pool when the read pool reports multiple failures', async ({
    assert,
  }) => {
    const live = join(root, 'barbara-gordon.db')
    openDatabase(live).close()
    const db = lucid(live)
    const { connection } = replica(db)
    const write = connection.client
    const read = connection.readClient
    const writeDescriptor = Object.getOwnPropertyDescriptor(write, 'destroy')!
    const readDescriptor = Object.getOwnPropertyDescriptor(read, 'destroy')!
    const destroyWrite = write.destroy.bind(write)
    const destroyRead = read.destroy.bind(read)
    const disconnectFailure = new Error('Barbara Gordon read disconnect failed')
    const clientFailure = new Error('Barbara Gordon read client cleanup failed')
    Object.defineProperty(write, 'destroy', { configurable: true, value: async () => {} })
    Object.defineProperty(read, 'destroy', {
      configurable: true,
      value: async () => {
        connection.emit('disconnect:error', disconnectFailure)
        throw clientFailure
      },
    })
    try {
      let failure: unknown
      try {
        await confirmedOperator(db).run(async () => 'done')
      } catch (error) {
        failure = error
      }
      assert.instanceOf(failure, AggregateError)
      const failures = (failure as AggregateError).errors
      assert.deepEqual(failures.slice(0, 2), [disconnectFailure, clientFailure])
      assert.lengthOf(failures, 3)
      assert.match((failures[2] as Error).message, /replica pool cleanup incomplete: write$/)
    } finally {
      Object.defineProperty(write, 'destroy', writeDescriptor)
      Object.defineProperty(read, 'destroy', readDescriptor)
      await destroyWrite()
      await destroyRead()
      await db.manager.closeAll()
    }
  })

  test('preserves a Knex rejection and waits for a sibling after a Lucid listener throws', async ({
    assert,
  }) => {
    const live = join(root, 'barbara-gordon.db')
    openDatabase(live).close()
    const db = lucid(live)
    const primary = db.connection().getWriteClient().client.pool as unknown as {
      destroy(): Promise<unknown>
    }
    const primaryConnection = db.manager.get(db.primaryConnectionName)!.connection!
    const { connection: sibling } = replica(db)
    const primaryFailure = new Error('Barbara Gordon primary pool failed')
    const listenerFailure = new Error('Barbara Gordon Lucid listener failed')
    const siblingFailure = new Error('Barbara Gordon sibling pool failed')
    const listenerCalled = Promise.withResolvers<void>()
    const siblingStarted = Promise.withResolvers<void>()
    const finishSibling = Promise.withResolvers<void>()
    const directClose = db.manager.close.bind(db.manager)
    db.manager.close = directClose
    const destroyPrimary = primary.destroy.bind(primary)
    primary.destroy = async () => {
      throw primaryFailure
    }
    const throwingListener = () => {
      listenerCalled.resolve()
      throw listenerFailure
    }
    primaryConnection.on('disconnect:error', throwingListener)
    const write = sibling.client
    const read = sibling.readClient
    const writeDescriptor = Object.getOwnPropertyDescriptor(write, 'destroy')!
    const readDescriptor = Object.getOwnPropertyDescriptor(read, 'destroy')!
    const destroyWrite = write.destroy.bind(write)
    const destroyRead = read.destroy.bind(read)
    Object.defineProperty(write, 'destroy', {
      configurable: true,
      value: async () => {
        siblingStarted.resolve()
        await finishSibling.promise
        await destroyWrite()
      },
    })
    Object.defineProperty(read, 'destroy', {
      configurable: true,
      value: async () => {
        throw siblingFailure
      },
    })
    let handle!: NativeDatabase & { open: boolean }
    let complete = false
    const outcome = confirmedOperator(db)
      .run(async (borrowed) => {
        handle = borrowed as typeof handle
      })
      .then(
        () => {
          complete = true
          return undefined
        },
        (error: unknown) => {
          complete = true
          return error
        }
      )
    try {
      await Promise.all([listenerCalled.promise, siblingStarted.promise])
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.isFalse(complete)
      assert.isTrue(handle.open)
      const other = openDatabase(live, { timeout: 0 })
      try {
        assert.throws(() => other.exec('BEGIN EXCLUSIVE'), /locked/)
      } finally {
        other.close()
      }
      finishSibling.resolve()
      const failure = await outcome
      assert.instanceOf(failure, AggregateError)
      const failures = (failure as AggregateError).errors
      assert.lengthOf(failures, 3)
      assert.strictEqual(failures[0], primaryFailure)
      assert.strictEqual(failures[1], listenerFailure)
      assert.strictEqual(failures[2], siblingFailure)
      assert.isFalse(handle.open)
      assert.strictEqual(db.manager.close, directClose)
    } finally {
      finishSibling.resolve()
      await outcome
      primaryConnection.removeListener('disconnect:error', throwingListener)
      primary.destroy = destroyPrimary
      Object.defineProperty(write, 'destroy', writeDescriptor)
      Object.defineProperty(read, 'destroy', readDescriptor)
      await destroyPrimary()
      await destroyRead()
      await db.manager.closeAll()
    }
  })

  test('still closes managed connections when a pool observer cannot be installed', async ({
    assert,
  }) => {
    const live = join(root, 'barbara-gordon.db')
    openDatabase(live).close()
    const db = lucid(live)
    const { connection } = replica(db)
    Object.defineProperty(connection.client, 'destroy', { configurable: false })
    let handle!: NativeDatabase & { open: boolean }
    try {
      await assert.rejects(
        () =>
          confirmedOperator(db).run(async (borrowed) => {
            handle = borrowed as typeof handle
          }),
        TypeError,
        /Cannot redefine property: destroy/
      )
      assert.isFalse(handle.open)
      assert.isFalse(db.manager.isConnected(db.primaryConnectionName))
      assert.isFalse(db.manager.isConnected('replica'))
      assert.equal(connection.listenerCount('disconnect:error'), 0)
    } finally {
      await db.manager.closeAll()
    }
  })

  test('completes both secondary replica pools on success', async ({ assert }) => {
    const live = join(root, 'live.db')
    openDatabase(live).close()
    const db = lucid(live)
    const { connection } = replica(db)
    const completed: string[] = []
    connection.client.client.pool.on('poolDestroySuccess', () => completed.push('write'))
    connection.readClient.client.pool.on('poolDestroySuccess', () => completed.push('read'))
    assert.equal(await confirmedOperator(db).run(async () => 'done'), 'done')
    assert.deepEqual(completed, ['write', 'read'])
    assert.equal(connection.listenerCount('disconnect:error'), 0)
  })

  test('rejects a second operator while the first owns the lease', async ({ assert }) => {
    const live = join(root, 'live.db')
    openDatabase(live).close()
    const db = lucid(live)
    let resume!: () => void
    const held = new Promise<void>((resolve) => {
      resume = resolve
    })
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const first = confirmedOperator(db).run(async () => {
      entered()
      await held
    })
    await started
    try {
      await assert.rejects(() => confirmedOperator(db).run(async () => {}), /already using/)
    } finally {
      resume()
      await first
    }
  })

  test('reports an unowned original release even when manager cleanup resolves', async ({
    assert,
  }) => {
    const live = join(root, 'live.db')
    openDatabase(live).close()
    const db = lucid(live)
    const owner = db.connection().getWriteClient().client.pool as unknown as {
      release(handle: unknown): boolean
    }
    await assert.rejects(
      () =>
        confirmedOperator(db).run(async (handle) => {
          assert.isTrue(owner.release(handle))
        }),
      /refused the handle release/
    )
  })

  test('reports the real pool destroy failure and preserves an earlier work error', async ({
    assert,
  }) => {
    const live = join(root, 'live.db')
    openDatabase(live).close()
    const db = lucid(live)
    const work = new Error('work failed')
    const destroy = new Error('native destroy failed')
    const knex = db.connection().getWriteClient().client as unknown as {
      destroyRawConnection(handle: unknown): Promise<void>
    }
    const original = knex.destroyRawConnection.bind(knex)
    let handle!: ReturnType<typeof openDatabase>
    try {
      await confirmedOperator(db).run(async (borrowed) => {
        handle = borrowed as typeof handle
        knex.destroyRawConnection = async () => {
          throw destroy
        }
        throw work
      })
      assert.fail('Expected work and destroy failures')
    } catch (error) {
      assert.instanceOf(error, AggregateError)
      assert.deepEqual((error as AggregateError).errors, [work, destroy])
    } finally {
      knex.destroyRawConnection = original
    }
    assert.isFalse((handle as typeof handle & { open: boolean }).open)
  })

  test('reports a primary handle left open after observed pool cleanup', async ({ assert }) => {
    const live = join(root, 'live.db')
    openDatabase(live).close()
    const db = lucid(live)
    const knex = db.connection().getWriteClient().client as unknown as {
      destroyRawConnection(handle: unknown): Promise<void>
    }
    const original = knex.destroyRawConnection.bind(knex)
    let handle!: ReturnType<typeof openDatabase>
    try {
      await assert.rejects(
        () =>
          confirmedOperator(db).run(async (borrowed) => {
            handle = borrowed as typeof handle
            knex.destroyRawConnection = async () => {}
          }),
        errors.E_BACKUP_OPERATOR_CLEANUP,
        'Operator connection sqlite pool cleanup incomplete: write'
      )
    } finally {
      knex.destroyRawConnection = original
    }
    assert.isFalse((handle as typeof handle & { open: boolean }).open)
  })

  test('reports loan pool shutdown failure after still closing the owned handle', async ({
    assert,
  }) => {
    const live = join(root, 'live.db')
    openDatabase(live).close()
    const db = lucid(live)
    const owner = db.connection().getWriteClient().client.pool as unknown as {
      constructor: { prototype: { destroy(this: unknown): Promise<unknown> } }
    }
    const poolPrototype = owner.constructor.prototype
    const originalDestroy = poolPrototype.destroy
    const sentinel = new Error('loan pool destroy failed')
    let handle!: ReturnType<typeof openDatabase>
    poolPrototype.destroy = async function (this: unknown) {
      await originalDestroy.call(this)
      if (this !== owner) throw sentinel
    }
    try {
      await confirmedOperator(db).run(async (borrowed) => {
        handle = borrowed as typeof handle
        return 'complete work'
      })
      assert.fail('Expected the loan pool failure')
    } catch (error) {
      assert.equal(error, sentinel)
    } finally {
      poolPrototype.destroy = originalDestroy
    }
    assert.isFalse((handle as typeof handle & { open: boolean }).open)
  })

  test('reports an owner pool that throws while accepting the pinned handle', async ({
    assert,
  }) => {
    const live = join(root, 'live.db')
    openDatabase(live).close()
    const db = lucid(live)
    const owner = db.connection().getWriteClient().client.pool as unknown as {
      release(handle: unknown): boolean
    }
    const originalRelease = owner.release.bind(owner)
    const sentinel = new Error('owner release failed')
    let handle!: ReturnType<typeof openDatabase>
    owner.release = (borrowed) => {
      originalRelease(borrowed)
      throw sentinel
    }
    try {
      await confirmedOperator(db).run(async (borrowed) => {
        handle = borrowed as typeof handle
        return 'complete work'
      })
      assert.fail('Expected owner release failure')
    } catch (error) {
      assert.equal(error, sentinel)
    } finally {
      owner.release = originalRelease
    }
    assert.isFalse((handle as typeof handle & { open: boolean }).open)
  })

  test('reports native close failure after silent pool cleanup', async ({ assert }) => {
    const live = join(root, 'live.db')
    openDatabase(live).close()
    const db = lucid(live)
    const manager = db.manager as unknown as { closeAll(): Promise<void> }
    const originalCloseAll = manager.closeAll.bind(manager)
    const probe = openDatabase(live)
    const handlePrototype = Object.getPrototypeOf(probe) as {
      close: (this: { name: string }) => void
    }
    probe.close()
    const originalClose = handlePrototype.close
    const sentinel = new Error('native handle close failed')
    let handle!: ReturnType<typeof openDatabase>
    manager.closeAll = async () => {}
    handlePrototype.close = function () {
      if (this.name === live) throw sentinel
      originalClose.call(this)
    }
    try {
      await confirmedOperator(db).run(async (borrowed) => {
        handle = borrowed as typeof handle
        return 'complete work'
      })
      assert.fail('Expected pool cleanup and native close failures')
    } catch (error) {
      assert.instanceOf(error, AggregateError)
      assert.include((error as AggregateError).errors, sentinel)
    } finally {
      handlePrototype.close = originalClose
      manager.closeAll = originalCloseAll
      await originalCloseAll()
    }
    assert.isFalse((handle as typeof handle & { open: boolean }).open)
  })

  test('keeps independently managed connections available after first acquisition fails', async ({
    assert,
  }) => {
    const live = join(root, 'live.db')
    openDatabase(live).close()
    const db = lucid(live)
    const { connection } = replica(db)
    const knex = db.connection().getWriteClient().client as unknown as {
      acquireConnection(): Promise<unknown>
    }
    const original = knex.acquireConnection.bind(knex)
    const sentinel = new Error('first checkout failed')
    knex.acquireConnection = async () => {
      throw sentinel
    }
    try {
      await confirmedOperator(db).run(async () => assert.fail('Callback entered'))
      assert.fail('Expected first checkout failure')
    } catch (error) {
      assert.equal(error, sentinel)
      assert.isTrue(connection.ready)
      assert.isTrue(db.manager.isConnected('replica'))
    } finally {
      knex.acquireConnection = original
      await db.manager.closeAll()
    }
  })

  test('preserves primary work failure before direct manager rejection', async ({ assert }) => {
    const live = join(root, 'live.db')
    openDatabase(live).close()
    const db = lucid(live)
    const manager = db.manager as unknown as { closeAll(): Promise<void> }
    const original = manager.closeAll.bind(manager)
    const work = new Error('work failed')
    const cleanup = new Error('manager failed')
    manager.closeAll = async () => {
      await original()
      throw cleanup
    }
    try {
      await confirmedOperator(db).run(async () => {
        throw work
      })
      assert.fail('Expected both failures')
    } catch (error) {
      assert.instanceOf(error, AggregateError)
      assert.deepEqual((error as AggregateError).errors, [work, cleanup])
    } finally {
      manager.closeAll = original
    }
  })

  test('reports silent primary cleanup alongside work failure and closes the handle', async ({
    assert,
  }) => {
    const live = join(root, 'live.db')
    openDatabase(live).close()
    const db = lucid(live)
    const manager = db.manager as unknown as { closeAll(): Promise<void> }
    const original = manager.closeAll.bind(manager)
    const work = new Error('work failed')
    let handle!: ReturnType<typeof openDatabase>
    manager.closeAll = async () => {}
    try {
      await confirmedOperator(db).run(async (borrowed) => {
        handle = borrowed as typeof handle
        throw work
      })
      assert.fail('Expected both failures')
    } catch (error) {
      assert.instanceOf(error, AggregateError)
      const failures = (error as AggregateError).errors
      assert.equal(failures[0], work)
      assert.match((failures[1] as Error).message, /pool cleanup incomplete/)
      assert.isFalse((handle as typeof handle & { open: boolean }).open)
    } finally {
      manager.closeAll = original
      await original()
    }
  })

  test('preserves non-contention setup errors', async ({ assert }) => {
    const live = join(root, 'live.db')
    openDatabase(live).close()
    const db = lucid(live, {
      afterCreate: (handle: ReturnType<typeof openDatabase>, done: () => void) => {
        handle.exec('BEGIN')
        done()
      },
    })
    try {
      await assert.rejects(
        () => confirmedOperator(db).run(async () => assert.fail('entered')),
        /transaction/
      )
    } finally {
      await db.manager.closeAll()
    }
  })

  test('types run callback connection and infers generic return value', async ({
    assert,
    expectTypeOf,
  }) => {
    const live = join(root, 'live.db')
    makeLiveDatabase(live, { rows: 2 }).close()

    const summary = await confirmedOperator(lucid(live)).run(async (connection) => {
      expectTypeOf(connection).toEqualTypeOf<NativeDatabase>()
      const row = connection.prepare('SELECT count(*) AS c FROM items').get() as { c: number }
      return { count: row.c, inTransaction: connection.inTransaction }
    })

    expectTypeOf(summary).toEqualTypeOf<{ count: number; inTransaction: boolean }>()
    assert.deepEqual(summary, { count: 2, inTransaction: false })

    const voidRun = confirmedOperator(lucid(live)).run(async (connection) => {
      expectTypeOf(connection).toEqualTypeOf<NativeDatabase>()
    })
    expectTypeOf(voidRun).toEqualTypeOf<Promise<void>>()
    await voidRun
  })
})
