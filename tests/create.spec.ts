import { InvalidArgumentsException } from '@adonisjs/core/exceptions'
import { prepared } from './helpers.ts'
// @ts-expect-error better-sqlite3 does not publish declarations
import Database from 'better-sqlite3'
import { testWithHooks as test } from './helpers.ts'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
} from 'node:fs'
import { join } from 'node:path'
import { BackupArchive } from '../index.ts'
import { createBundle, listBundles, verifyBundle } from '../src/bundles.ts'
import { readDatabaseIntegrityProblem } from '../src/checks.ts'
import { acquireLock } from '../src/lock.ts'
import { BackupErrorDetails } from '../src/errors.ts'
import { InternalHooks } from '../src/internal_hooks.ts'
import { requireFormattedBundleName } from '../src/names.ts'
import { openDatabase } from '../src/native.ts'
import { SqliteBackup } from '../src/sqlite_backup.ts'
import {
  countItems,
  makeLiveDatabase,
  overwrite,
  startChild,
  stopChild,
  createTemporaryRoot,
  within,
} from './helpers.ts'

const code = (error: unknown) => (error as { code?: string }).code

test.group('createBundle', (group) => {
  let root: string
  let cleanup: () => void
  group.each.setup(() => {
    ;({ root, cleanup } = createTemporaryRoot())
    return () => cleanup()
  })

  test('service preparation refuses the live directory before changing its mode', ({ assert }) => {
    const directory = join(root, 'live')
    const live = join(directory, 'live.db')
    const directoryAlias = join(root, 'root-alias')
    const liveAlias = join(root, 'database-alias')
    mkdirSync(directory)
    chmodSync(directory, 0o750)
    makeLiveDatabase(live).close()
    symlinkSync(directory, directoryAlias)
    symlinkSync(live, liveAlias)

    for (const [backupRoot, filename] of [
      [directory, live],
      [directoryAlias, live],
      [directory, liveAlias],
    ]) {
      const backup = new SqliteBackup(
        { directory: backupRoot, keep: 7, lockTimeoutMs: 0, requireWal: false },
        {
          connection: 'main',
          connections: { main: { client: 'sqlite3', connection: { filename } } },
        }
      )
      backup.checkSource()
      assert.throws(() => backup.prepareDirectory(), /contains the live database/)
      assert.equal(statSync(directory).mode & 0o777, 0o750)
    }
  })

  test('service preparation supports a borrowed database without Lucid config', async ({
    assert,
  }) => {
    const directory = join(root, 'backups')
    const database = makeLiveDatabase(join(root, 'live.db'))
    const backup = new SqliteBackup(
      { directory, keep: 7, lockTimeoutMs: 0, requireWal: false },
      undefined
    )
    try {
      backup.prepareDirectory()
      const result = await backup.create({ database })
      assert.deepEqual(
        backup.list().map(({ name }) => name),
        [result.name]
      )
      assert.isNumber(database.pragma('schema_version', { simple: true }))
    } finally {
      database.close()
    }
  })

  test('owned reads refuse a source filename changed by the native driver', async ({ assert }) => {
    const ordinary = join(root, 'live.db')
    const spaced = `${ordinary} `
    const alias = join(root, 'alias.db')
    const directory = join(root, 'backups')
    const original = makeLiveDatabase(join(root, 'original.db'), { rows: 3 })
    original.close()
    assert.equal(countItems(join(root, 'original.db')), 3)
    renameSync(join(root, 'original.db'), spaced)
    makeLiveDatabase(ordinary, { rows: 7 }).close()
    assert.equal(countItems(ordinary), 7)
    const spacedBytes = readFileSync(spaced)
    const ordinaryBytes = readFileSync(ordinary)
    symlinkSync(spaced, alias)

    const config = {
      connection: 'main',
      connections: { main: { client: 'sqlite3', connection: { filename: spaced } } },
    }
    const service = new SqliteBackup(
      { directory, keep: 7, lockTimeoutMs: 0, requireWal: false },
      config
    )
    prepared({ directory })
    for (const check of [
      () => service.checkSource(),
      () => service.create(),
      () => createBundle(prepared({ livePath: spaced, directory })),
      () => createBundle(prepared({ livePath: alias, directory })),
    ]) {
      const error = await Promise.resolve()
        .then(check)
        .catch((caught: unknown) => caught)
      assert.equal((error as { code?: string } | undefined)?.code, 'E_BACKUP_SOURCE')
      assert.match(String(error), /better-sqlite3 changes its filename/)
    }
    assert.deepEqual(readFileSync(spaced), spacedBytes)
    assert.deepEqual(readFileSync(ordinary), ordinaryBytes)
    assert.deepEqual(
      readdirSync(directory).filter((name) => name.startsWith('bak-')),
      []
    )

    const normal = new SqliteBackup(
      { directory, keep: 7, lockTimeoutMs: 0, requireWal: false },
      {
        connection: 'main',
        connections: { main: { client: 'sqlite3', connection: { filename: ordinary } } },
      }
    )
    normal.checkSource()
    const result = await normal.create()
    assert.equal(countItems(join(result.path, 'db.sqlite')), 7)
  })

  test('publishes db, manifest and READY; files are read-only', async ({ assert }) => {
    const live = join(root, 'live.db')
    makeLiveDatabase(live).close()
    const result = await createBundle(prepared({ livePath: live, directory: join(root, 'b') }))
    assert.deepEqual(readdirSync(result.path).sort(), ['READY', 'db.sqlite', 'manifest.json'])
    for (const file of ['READY', 'db.sqlite', 'manifest.json']) {
      assert.equal(statSync(join(result.path, file)).mode & 0o777, 0o400, file)
    }
    const mtime = (file: string) => statSync(join(result.path, file), { bigint: true }).mtimeNs
    assert.isTrue(mtime('READY') >= mtime('manifest.json'), 'READY after manifest')
    assert.isTrue(mtime('manifest.json') >= mtime('db.sqlite'), 'manifest after database')
    const manifest = JSON.parse(readFileSync(join(result.path, 'manifest.json'), 'utf8'))
    assert.equal(manifest.sha256, result.manifest.sha256)
    assert.equal(manifest.sourceJournalMode, 'wal')
    assert.deepEqual(result.warnings, [])
    assert.equal(countItems(join(result.path, 'db.sqlite')), 200)
    assert.deepEqual(
      listBundles(join(root, 'b')).map((b) => b.name),
      [result.name]
    )
  })

  test('finishes while another process writes continuously', async ({ assert }) => {
    const live = join(root, 'live.db')
    makeLiveDatabase(live, { rows: 20_000 }).close()
    const writer = await startChild('writer', live)
    try {
      const result = await within(
        createBundle(prepared({ livePath: live, directory: join(root, 'b') })),
        15_000,
        'backup under sustained writes'
      )
      assert.isAtLeast(countItems(join(result.path, 'db.sqlite')), 20_000)
    } finally {
      await stopChild(writer)
    }
  }).timeout(30_000)

  test('a second create waits while the first backup yields in this process', async ({
    assert,
  }) => {
    const live = join(root, 'live.db')
    makeLiveDatabase(live, { rows: 20_000 }).close()
    const directory = join(root, 'b')
    let resolveCopying!: () => void
    const copying = new Promise<void>((resolve) => {
      resolveCopying = resolve
    })
    using stepHook = new InternalHooks()
    stepHook.onStep((step) => {
      if (step === 'create:copying') resolveCopying()
    })
    const first = createBundle(prepared({ livePath: live, directory }))
    await copying
    const second = createBundle(prepared({ livePath: live, directory, lockTimeoutMs: 5_000 }))
    const [one, two] = await within(Promise.all([first, second]), 10_000, 'overlapping creates')
    assert.notEqual(one.name, two.name)
    assert.equal(listBundles(directory).length, 2)
  }).timeout(15_000)

  test('a failed check publishes nothing', async ({ assert }) => {
    const live = join(root, 'live.db')
    const db = makeLiveDatabase(live)
    db.pragma('foreign_keys = OFF')
    const insert = db.prepare('INSERT INTO items(body, parent_id) VALUES (?, 999)')
    for (let index = 0; index < 2_000; index++) insert.run('orphan')
    db.close()
    const directory = join(root, 'b')
    await assert.rejects(
      () => createBundle(prepared({ livePath: live, directory })),
      /foreign_key_check: 2000 violation\(s\)/
    )
    assert.deepEqual(
      readdirSync(directory).filter((n) => n.startsWith('bak-')),
      []
    )
  })

  test('failed create unpublishes READY before a refused recursive cleanup', async ({ assert }) => {
    const live = join(root, 'live.db')
    makeLiveDatabase(live).close()
    const directory = join(root, 'b')
    mkdirSync(directory, { mode: 0o700 })
    let readyWritten = false
    using durabilityHook = new InternalHooks()
    durabilityHook.onDurability((event, path) => {
      if (event === 'write' && path.endsWith('/READY')) readyWritten = true
      if (readyWritten && event === 'sync' && path === directory)
        throw new Error('post publication failure')
    })
    using stepHook = new InternalHooks()
    stepHook.onStep((step) => {
      if (step === 'create:cleanup') throw new Error('recursive cleanup refused')
    })
    const error = await createBundle({ livePath: live, directory }).catch(
      (caught: unknown) => caught
    )
    assert.match(String((error as AggregateError).cause), /post publication failure/)
    assert.match(String(BackupErrorDetails.get(error)?.cleanupError), /recursive cleanup refused/)
    const bundles = readdirSync(directory).filter((name) => name.startsWith('bak-'))
    assert.lengthOf(bundles, 1)
    assert.isFalse(existsSync(join(directory, bundles[0], 'READY')))
  })

  test('source close failure preserves the create error and still releases the lock', async ({
    assert,
  }) => {
    const live = join(root, 'live.db')
    makeLiveDatabase(live).close()
    const directory = join(root, 'b')
    mkdirSync(directory, { mode: 0o700 })
    const prototype = Database.prototype as { close: (this: { name: string }) => void }
    const originalClose = prototype.close
    let failedHandle: { name: string } | undefined
    prototype.close = function () {
      if (this.name === live) {
        failedHandle = this
        throw new Error('source close failed')
      }
      originalClose.call(this)
    }
    using stepHook = new InternalHooks()
    stepHook.onStep((step) => {
      if (step === 'create:copied') throw new Error('copy interrupted')
    })
    try {
      const error = await createBundle({ livePath: live, directory }).catch(
        (caught: unknown) => caught
      )
      assert.match(String((error as AggregateError).cause), /copy interrupted/)
      assert.match(
        String(BackupErrorDetails.get(error)?.resourceCleanupErrors?.[0]),
        /source close failed/
      )
      acquireLock(directory).release()
    } finally {
      prototype.close = originalClose
      if (failedHandle) originalClose.call(failedHandle)
    }
  })

  test('keeps a non-Error copy failure with a source close failure', async ({ assert }) => {
    const live = join(root, 'live.db')
    makeLiveDatabase(live).close()
    const directory = join(root, 'b')
    const prototype = Database.prototype as { close: (this: { name: string }) => void }
    const originalClose = prototype.close
    const closeFailure = new Error('source close failure')
    let source: { name: string } | undefined
    prototype.close = function () {
      if (this.name === live) {
        source = this
        throw closeFailure
      }
      originalClose.call(this)
    }
    using stepHook = new InternalHooks()
    stepHook.onStep((step) => {
      if (step === 'create:copied') throw null
    })
    try {
      const failure = await createBundle(prepared({ livePath: live, directory })).catch(
        (error: unknown) => error
      )
      assert.instanceOf(failure, AggregateError)
      assert.deepEqual((failure as AggregateError).errors, [null, closeFailure])
      const details = BackupErrorDetails.get(failure)
      assert.deepEqual(details?.resourceCleanupErrors, [closeFailure])
      assert.isTrue(Object.isFrozen(details?.resourceCleanupErrors))
      assert.isFalse(Reflect.set(details!.resourceCleanupErrors!, '0', null))
      assert.isFalse(Object.hasOwn(failure as object, 'resourceCleanupErrors'))
      assert.deepEqual(listBundles(directory), [])
    } finally {
      prototype.close = originalClose
      if (source) originalClose.call(source)
    }
  })

  test('aggregates source, bundle removal and lock cleanup failures in order', async ({
    assert,
  }) => {
    const live = join(root, 'helena-bertinelli.db')
    makeLiveDatabase(live).close()
    const directory = join(root, 'b')
    mkdirSync(directory, { mode: 0o700 })
    const lockPath = join(directory, '.backup.lock')
    const prototype = Database.prototype as { close: (this: { name: string }) => void }
    const originalClose = prototype.close
    const sourceFailure = new Error('source close failure')
    const removalFailure = new Error('recursive cleanup refused')
    const lockFailure = new Error('lock close failure')
    const handles: Array<{ name: string }> = []
    prototype.close = function () {
      if (this.name === live) {
        handles.push(this)
        throw sourceFailure
      }
      if (this.name === lockPath) {
        handles.push(this)
        throw lockFailure
      }
      originalClose.call(this)
    }
    using stepHook = new InternalHooks()
    stepHook.onStep((step) => {
      if (step === 'create:cleanup') throw removalFailure
    })
    try {
      const failure = await createBundle({ livePath: live, directory }).catch(
        (error: unknown) => error
      )
      assert.instanceOf(failure, AggregateError)
      assert.deepEqual((failure as AggregateError).errors, [
        sourceFailure,
        removalFailure,
        lockFailure,
      ])
      assert.strictEqual(BackupErrorDetails.get(failure)?.cleanupError, removalFailure)
      assert.deepEqual(BackupErrorDetails.get(failure)?.resourceCleanupErrors, [
        sourceFailure,
        lockFailure,
      ])
      assert.deepEqual(listBundles(directory), [])
    } finally {
      prototype.close = originalClose
      for (const handle of handles) originalClose.call(handle)
    }
  })

  test('preserves an incoming aggregate and wraps it only when bundle cleanup fails', async ({
    assert,
  }) => {
    const livePath = join(root, 'carol-ferris.db')
    makeLiveDatabase(livePath).close()
    const archive = new BackupArchive(join(root, 'b'))
    archive.prepareDirectory()
    const original = new AggregateError(
      [new Error('copy failed'), new Error('copy handle cleanup failed')],
      'copy and close failed'
    )
    const removalFailure = new Error('recursive cleanup refused')
    let failedRemoval = false
    using stepHook = new InternalHooks()
    stepHook.onStep((step) => {
      if (step === 'create:copied') throw original
      if (step === 'create:cleanup' && failedRemoval) throw removalFailure
    })
    const create = () => archive.create({ livePath }).catch((error: unknown) => error)
    assert.strictEqual(await create(), original)
    failedRemoval = true
    const error = (await create()) as AggregateError
    assert.instanceOf(error, AggregateError)
    assert.notStrictEqual(error, original)
    assert.strictEqual(error.errors[0], original)
    assert.deepEqual(error.errors.slice(1), [removalFailure])
    assert.strictEqual(BackupErrorDetails.get(error)?.cleanupError, removalFailure)
    assert.isFalse(Object.hasOwn(original, 'cleanupError'))
  })

  for (const stage of ['checkpoint', 'migration journal', 'close'] as const) {
    const name =
      stage === 'close'
        ? 'reports a copied database close failure on its own'
        : `preserves the copied database ${stage} error when closing also fails`
    test(name, async ({ assert }) => {
      const livePath = join(root, 'mari-mccabe.db')
      makeLiveDatabase(livePath).close()
      const archive = new BackupArchive(join(root, 'b'))
      archive.prepareDirectory()
      type Handle = { name: string }
      const prototype = Database.prototype as {
        close: (this: Handle) => void
        pragma: (this: Handle, sql: string, options?: { simple?: boolean }) => unknown
        prepare: (this: Handle, sql: string) => unknown
      }
      const { pragma, prepare, close } = prototype
      const primary = Object.freeze(new Error(`${stage} failed`))
      const closeFailure = new Error('copied database close failed')
      let failedHandle: Handle | undefined
      const isCopy = (handle: Handle) => handle.name.endsWith('/db.sqlite')
      prototype.pragma = function (sql, options) {
        if (stage !== 'migration journal' && isCopy(this) && sql === 'wal_checkpoint(TRUNCATE)') {
          failedHandle = this
          if (stage === 'checkpoint') throw primary
        }
        return pragma.call(this, sql, options)
      }
      prototype.prepare = function (sql) {
        if (stage === 'migration journal' && isCopy(this) && sql.includes('main.sqlite_schema')) {
          failedHandle = this
          throw primary
        }
        return prepare.call(this, sql)
      }
      prototype.close = function () {
        close.call(this)
        if (this === failedHandle) throw closeFailure
      }
      try {
        const error = await archive.create({ livePath }).catch((caught: unknown) => caught)
        if (stage === 'close') {
          assert.strictEqual(error, closeFailure)
        } else {
          assert.instanceOf(error, AggregateError)
          assert.deepEqual((error as AggregateError).errors, [primary, closeFailure])
          assert.deepEqual(BackupErrorDetails.get(error)?.resourceCleanupErrors, [closeFailure])
        }
        assert.deepEqual(archive.list(), [])
        archive.acquireLock().release()
      } finally {
        prototype.close = close
        prototype.pragma = pragma
        prototype.prepare = prepare
      }
    })
  }

  test('preserves the failed lock release aggregate and the published bundle', async ({
    assert,
  }) => {
    const livePath = join(root, 'live.db')
    makeLiveDatabase(livePath).close()
    const archive = new BackupArchive(join(root, 'b'))
    archive.prepareDirectory()
    const lockPath = join(archive.directory, '.backup.lock')
    const prototype = Database.prototype as {
      exec: (this: { name: string }, sql: string) => unknown
      close: (this: { name: string }) => void
    }
    const originalExec = prototype.exec
    const originalClose = prototype.close
    const closeFailure = new Error('lock close failed')
    let lockHandle: { name: string } | undefined
    prototype.exec = function (sql) {
      if (this.name === lockPath && sql === 'ROLLBACK') throw false
      return originalExec.call(this, sql)
    }
    prototype.close = function () {
      if (this.name === lockPath) {
        lockHandle = this
        throw closeFailure
      }
      originalClose.call(this)
    }
    try {
      const failure: unknown = await archive.create({ livePath }).catch((error: unknown) => error)
      assert.instanceOf(failure, AggregateError)
      const aggregate = failure as AggregateError
      assert.strictEqual(aggregate.errors[0], false)
      assert.strictEqual(aggregate.errors[1], closeFailure)
      assert.deepEqual(BackupErrorDetails.get(aggregate)?.resourceCleanupErrors, aggregate.errors)
      assert.equal(archive.verify().name, archive.list()[0]?.name)
    } finally {
      prototype.exec = originalExec
      prototype.close = originalClose
      if (lockHandle) originalClose.call(lockHandle)
    }
  })

  test('a lock close failure after rollback leaves a verified recovery point', async ({
    assert,
  }) => {
    const livePath = join(root, 'dinah-lance.db')
    makeLiveDatabase(livePath).close()
    const archive = new BackupArchive(join(root, 'b'))
    archive.prepareDirectory()
    const prototype = Database.prototype as { close: (this: { name: string }) => void }
    const originalClose = prototype.close
    const closeFailure = new Error('archive lock close failed')
    prototype.close = function () {
      originalClose.call(this)
      if (this.name === join(archive.directory, '.backup.lock')) throw closeFailure
    }
    try {
      const failure = await archive.create({ livePath }).catch((error: unknown) => error)
      assert.strictEqual(failure, closeFailure)
      assert.equal(archive.verify().name, archive.list()[0]?.name)
    } finally {
      prototype.close = originalClose
    }
    archive.acquireLock().release()
  })

  test('a source close failure cleans up while holding the archive lock', async ({ assert }) => {
    const live = join(root, 'barbara-gordon.db')
    makeLiveDatabase(live).close()
    const directory = join(root, 'b')
    mkdirSync(directory, { mode: 0o700 })
    const prototype = Database.prototype as { close: (this: { name: string }) => void }
    const originalClose = prototype.close
    let failedHandle: { name: string } | undefined
    let pruneFailure: unknown
    prototype.close = function () {
      if (this.name === live) {
        failedHandle = this
        throw new Error('native close failed')
      }
      originalClose.call(this)
    }
    using stepHook = new InternalHooks()
    stepHook.onStep((step) => {
      if (step !== 'create:cleanup') return
      try {
        new BackupArchive(directory).prune({ keep: 1, lockTimeoutMs: 50 })
      } catch (error) {
        pruneFailure = error
      }
      throw new Error('recursive cleanup refused')
    })
    try {
      const error = await createBundle({ livePath: live, directory }).catch(
        (caught: unknown) => caught
      )
      assert.instanceOf(error, AggregateError)
      assert.match(String((error as AggregateError).errors[0]), /native close failed/)
      assert.match(String(BackupErrorDetails.get(error)?.cleanupError), /recursive cleanup refused/)
      assert.match(String(pruneFailure), /is locked by an operation on this event loop/)
      assert.equal(code(pruneFailure), 'E_BACKUP_LOCKED')
      assert.deepEqual(listBundles(directory), [])
      assert.throws(() => verifyBundle(directory), /no READY bundle/)
      acquireLock(directory).release()
    } finally {
      prototype.close = originalClose
      if (failedHandle) originalClose.call(failedHandle)
    }
  })

  test('keeps a clock failure with an unreadable message before source cleanup failure', async ({
    assert,
  }) => {
    const livePath = join(root, 'raven.db')
    makeLiveDatabase(livePath).close()
    const directory = join(root, 'b')
    const primary = new Error()
    Object.defineProperty(primary, 'message', {
      get() {
        throw new Error('Raven message getter was invoked')
      },
    })
    const closeFailure = new Error('Raven source close failed')
    const prototype = Database.prototype as { close: (this: { name: string }) => void }
    const originalClose = prototype.close
    prototype.close = function () {
      originalClose.call(this)
      if (this.name === livePath) throw closeFailure
    }
    try {
      const failure: unknown = await createBundle({
        ...prepared({ livePath, directory }),
        now: () => {
          throw primary
        },
      }).catch((error: unknown) => error)
      assert.instanceOf(failure, AggregateError)
      const aggregate = failure as AggregateError
      assert.strictEqual(aggregate.cause, primary)
      assert.strictEqual(aggregate.errors[0], primary)
      assert.strictEqual(aggregate.errors[1], closeFailure)
      assert.deepEqual(listBundles(directory), [])
      acquireLock(directory).release()
    } finally {
      prototype.close = originalClose
    }
  })

  test('a frozen create error preserves a failed bundle cleanup', async ({ assert }) => {
    const livePath = join(root, 'kate-kane.db')
    makeLiveDatabase(livePath).close()
    const directory = join(root, 'b')
    const primary = Object.freeze(new Error('copy interrupted'))
    const cleanupFailure = new Error('recursive cleanup refused')
    using stepHook = new InternalHooks()
    stepHook.onStep((step) => {
      if (step === 'create:copied') throw primary
      if (step === 'create:cleanup') throw cleanupFailure
    })
    const failure = await createBundle(prepared({ livePath, directory })).catch(
      (error: unknown) => error
    )
    assert.instanceOf(failure, AggregateError)
    assert.deepEqual((failure as AggregateError).errors, [primary, cleanupFailure])
    assert.strictEqual(BackupErrorDetails.get(failure)?.cleanupError, cleanupFailure)
    acquireLock(directory).release()
  })

  test('non-Error work and recursive cleanup failures both remain observable', async ({
    assert,
  }) => {
    const live = join(root, 'live.db')
    makeLiveDatabase(live).close()
    const directory = join(root, 'b')
    using stepHook = new InternalHooks()
    stepHook.onStep((step) => {
      if (step === 'create:copied') throw null
      if (step === 'create:cleanup') throw 0
    })
    const failure = await createBundle(prepared({ livePath: live, directory })).catch(
      (error: unknown) => error
    )
    assert.instanceOf(failure, AggregateError)
    assert.deepEqual((failure as AggregateError).errors, [null, 0])
    assert.isFalse(Object.hasOwn(failure as object, 'cleanupError'))
    assert.equal(BackupErrorDetails.get(failure)?.cleanupError, 0)
  })

  test('readDatabaseIntegrityProblem reports page corruption', async ({ assert }) => {
    const path = join(root, 'corrupt.db')
    makeLiveDatabase(path, { rows: 2000, wal: false }).close()
    assert.isNull(readDatabaseIntegrityProblem(path))
    overwrite(path, 4096 * 40, 'zzzzzzzzzzzz') // page header, not row text
    assert.isNotNull(readDatabaseIntegrityProblem(path))
    assert.match(readDatabaseIntegrityProblem(join(root, 'missing.db'))!.message, /cannot open/)
  })

  test('readDatabaseIntegrityProblem reports an index that disagrees with its table', async ({
    assert,
  }) => {
    const path = join(root, 'index.db')
    const db = openDatabase(path)
    db.exec(
      'CREATE TABLE small(k TEXT); CREATE INDEX small_k ON small(k);' +
        "INSERT INTO small VALUES ('aaaaaaaaaaaaaaaa'), ('bbbbbbbbbbbbbbbb'), ('cccccccccccccccc')"
    )
    const { r: rootPage } = db
      .prepare("SELECT rootpage AS r FROM sqlite_schema WHERE name = 'small_k'")
      .get() as { r: number }
    db.close()
    // Change one key inside the index leaf: the file stays readable, integrity_check returns rows.
    overwrite(path, rootPage * 4096 - 8, 'zzzz')
    assert.equal(
      readDatabaseIntegrityProblem(path)?.message,
      'integrity_check: row 1 missing from index small_k'
    )
  })

  test('a non-WAL source warns, or fails when WAL is required', async ({ assert }) => {
    const live = join(root, 'live.db')
    makeLiveDatabase(live, { wal: false }).close()
    const directory = join(root, 'b')
    const warned = await createBundle(prepared({ livePath: live, directory }))
    assert.match(warned.warnings[0]!, /journal_mode=delete/)
    try {
      await createBundle(prepared({ livePath: live, directory, requireWal: true }))
      assert.fail('should require WAL')
    } catch (error) {
      assert.equal(code(error), 'E_BACKUP_SOURCE')
    }
    assert.lengthOf(
      readdirSync(directory).filter((n) => n.startsWith('bak-')),
      1
    )
  })

  test('names keep increasing when the clock steps back', async ({ assert }) => {
    const live = join(root, 'live.db')
    makeLiveDatabase(live).close()
    const directory = join(root, 'b')
    const t = Date.UTC(2030, 0, 1)
    const first = await createBundle(prepared({ livePath: live, directory, now: () => t }))
    // Back 23 h: within the allowance, so the name follows the newest bundle.
    const second = await createBundle(
      prepared({ livePath: live, directory, now: () => t - 23 * 3_600_000 })
    )
    assert.isTrue(second.name > first.name)
    assert.equal(second.name, requireFormattedBundleName(t + 1))
    // Back 25 h: refused instead of naming a bundle a day ahead of the clock.
    await assert.rejects(
      () => createBundle(prepared({ livePath: live, directory, now: () => t - 25 * 3_600_000 })),
      /more than 24 h after the clock/
    )
  })

  test('refuses while locked, and refuses a directory holding the live file', async ({
    assert,
  }) => {
    const live = join(root, 'live.db')
    makeLiveDatabase(live).close()
    const directory = join(root, 'b')
    mkdirSync(directory)
    const lock = acquireLock(directory)
    try {
      await createBundle(prepared({ livePath: live, directory }))
      assert.fail('should be locked')
    } catch (error) {
      assert.equal(code(error), 'E_BACKUP_LOCKED')
    } finally {
      lock.release()
    }
    try {
      await createBundle(prepared({ livePath: live, directory: root }))
      assert.fail('should refuse')
    } catch (error) {
      assert.equal(code(error), 'E_BACKUP_UNSAFE')
    }
    try {
      await createBundle(prepared({ livePath: join(root, 'missing.db'), directory }))
      assert.fail('should refuse')
    } catch (error) {
      assert.equal(code(error), 'E_BACKUP_SOURCE')
    }
    assert.isFalse(existsSync(join(root, 'missing.db')))
  })

  test('rejects createBundle when neither or both of livePath and source.database are provided', async ({
    assert,
  }) => {
    const live = join(root, 'live.db')
    const db = makeLiveDatabase(live)
    const directory = join(root, 'b')
    try {
      await assert.rejects(
        () =>
          createBundle({
            directory,
          } as unknown as Parameters<typeof createBundle>[0]),
        InvalidArgumentsException
      )
      await assert.rejects(
        () =>
          createBundle({
            directory,
            livePath: live,
            source: { database: db },
          } as unknown as Parameters<typeof createBundle>[0]),
        InvalidArgumentsException
      )
    } finally {
      db.close()
    }
  })
})
