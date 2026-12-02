import { prepared } from './helpers.ts'
import { testWithHooks as test } from './helpers.ts'
// @ts-expect-error better-sqlite3 does not publish declarations
import Database from 'better-sqlite3'
import fs, {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { mock } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createBundle, listBundles, verifyBundle } from '../src/bundles.ts'
import { defineConfig } from '../src/define_config.ts'
import { BackupArchive, errors } from '../index.ts'
import { InternalHooks } from '../src/internal_hooks.ts'
import { acquireLock } from '../src/lock.ts'
import { pruneBundles } from '../src/prune.ts'
import { SqliteBackup } from '../src/sqlite_backup.ts'
import {
  failDirectorySync,
  makeLiveDatabase,
  overwrite,
  startChild,
  stopChild,
  createTemporaryRoot,
} from './helpers.ts'

const { BackupErrorDetails, E_BACKUP_PRUNE_FAILURE } = errors

test.group('pruneBundles', (group) => {
  let root: string
  let cleanup: () => void
  let live: string
  let directory: string
  group.each.setup(() => {
    ;({ root, cleanup } = createTemporaryRoot())
    live = join(root, 'live.db')
    directory = join(root, 'b')
    makeLiveDatabase(live).close()
    return () => cleanup()
  })

  const createMany = async (count: number) => {
    const names: string[] = []
    for (let i = 0; i < count; i++) {
      const created = await createBundle(prepared({ livePath: live, directory }))
      names.push(created.name)
    }
    return names
  }

  test('keeps the newest verified bundles and removes crashed unfinished ones', async ({
    assert,
  }) => {
    const names = await createMany(4)
    const crashed = join(directory, 'bak-utc-20010101-000000-000')
    mkdirSync(crashed)
    writeFileSync(join(crashed, 'db.sqlite'), 'partial')
    mkdirSync(join(directory, 'not-a-bundle'))
    writeFileSync(join(directory, 'bak-utc-20010101-000000-001'), 'a file, not a bundle')
    const result = pruneBundles({ directory, keep: 2 })
    assert.deepEqual(result.removed, names.slice(0, 2))
    assert.deepEqual(result.abandoned, ['bak-utc-20010101-000000-000'])
    assert.deepEqual(result.failed, [])
    assert.deepEqual(
      listBundles(directory).map((b) => b.name),
      names.slice(2)
    )
    assert.isTrue(existsSync(join(directory, 'not-a-bundle')))
    assert.isTrue(existsSync(join(directory, 'bak-utc-20010101-000000-001')))
    assert.isTrue(existsSync(live))
  })

  test('async prune lets the event loop run between real checks while keeping the writer lock', async ({
    assert,
  }) => {
    const [excess, retained, damaged] = await createMany(3)
    const damagedPath = join(directory, damaged!, 'db.sqlite')
    chmodSync(damagedPath, 0o600)
    overwrite(damagedPath, 0, 'bad header')

    const archive = new BackupArchive(directory)
    const events: string[] = []
    let observation: Promise<{ visible: string[]; createOutcome: unknown }> | undefined
    // The test observes the real native pragma through better-sqlite3's runtime prototype.
    const prototype = Database.prototype as {
      pragma(this: { name: string }, sql: string): unknown
    }
    const originalPragma = prototype.pragma
    const pragma = mock.method(prototype, 'pragma', function (this: { name: string }, sql: string) {
      const result = originalPragma.call(this, sql)
      if (sql === 'integrity_check' && this.name === join(directory, excess!, 'db.sqlite')) {
        events.push('checked oldest')
        observation = setImmediate().then(async () => {
          events.push('event loop callback')
          const visible = archive.list().map(({ name }) => name)
          const createOutcome = await archive.create({ livePath: live }).catch((error: unknown) => {
            // The attempted writer must report the lock conflict to the caller.
            return error
          })
          return { visible, createOutcome }
        })
      }
      if (sql === 'integrity_check' && this.name === join(directory, retained!, 'db.sqlite')) {
        events.push('checked retained')
      }
      return result
    })
    let result
    try {
      result = await archive.pruneCooperatively({ keep: 1 })
    } finally {
      pragma.mock.restore()
    }

    const duringCheck = await observation
    assert.deepEqual(events, ['checked oldest', 'event loop callback', 'checked retained'])
    assert.deepEqual(duringCheck?.visible, [excess, retained, damaged])
    assert.instanceOf(duringCheck?.createOutcome, errors.E_BACKUP_LOCKED)
    assert.deepEqual(result.removed, [excess])
    assert.deepEqual(
      result.failed.map(({ name }) => name),
      [damaged]
    )
    assert.match(result.failed[0]!.reason, /checksum does not match manifest/)
    assert.equal(archive.verify(retained).name, retained)
    assert.isTrue(existsSync(join(directory, damaged!, 'READY')))
    archive.acquireLock().release()
  })

  test('counts only verified recovery points and retains invalid publications for diagnosis', async ({
    assert,
  }) => {
    const [excess, retained] = await createMany(2)
    const malformed = await createBundle(prepared({ livePath: live, directory }))
    const badJournal = await createBundle(prepared({ livePath: live, directory }))
    const malformedManifest = join(malformed.path, 'manifest.json')
    const journalManifest = join(badJournal.path, 'manifest.json')
    chmodSync(malformedManifest, 0o600)
    writeFileSync(malformedManifest, '{')
    chmodSync(journalManifest, 0o600)
    writeFileSync(
      journalManifest,
      JSON.stringify({
        ...badJournal.manifest,
        migrations: { table: 'adonis_schema', count: 1, last: 'create_items' },
      })
    )

    const result = pruneBundles({ directory, keep: 1 })

    assert.deepEqual(result.removed, [excess])
    assert.deepEqual(result.abandoned, [])
    assert.deepEqual(
      result.failed.map(({ name }) => name),
      [malformed.name, badJournal.name]
    )
    assert.match(result.failed[0]!.reason, /verification failed: .*manifest is unreadable/)
    assert.match(result.failed[1]!.reason, /verification failed: .*journal .*does not match/)
    assert.isTrue(existsSync(join(malformed.path, 'READY')))
    assert.isTrue(existsSync(join(badJournal.path, 'READY')))
    assert.equal(verifyBundle(directory, retained).name, retained)
  })

  test('preserves a bundle with a broken READY link and keeps a verified recovery point', async ({
    assert,
  }) => {
    const [excess, retained, damaged] = await createMany(3)
    const marker = join(directory, damaged!, 'READY')
    unlinkSync(marker)
    symlinkSync('missing-ready-marker', marker)

    const result = pruneBundles({ directory, keep: 1 })

    assert.deepEqual(result.removed, [excess])
    assert.deepEqual(result.abandoned, [])
    assert.deepEqual(result.failed, [
      { name: damaged, reason: 'verification failed: expected a regular READY file' },
    ])
    assert.isTrue(lstatSync(marker).isSymbolicLink())
    assert.isTrue(existsSync(join(directory, damaged!, 'db.sqlite')))
    assert.equal(verifyBundle(directory, retained).name, retained)
  })

  test('preserves all bundles and releases the lock on a manifest read error', async ({
    assert,
  }) => {
    const names = await createMany(3)
    const unfinished = join(directory, 'bak-utc-20010101-000000-000')
    mkdirSync(unfinished)
    const manifest = join(directory, names.at(-1)!, 'manifest.json')
    const readError = Object.assign(new Error('manifest read I/O error'), { code: 'EIO' })
    const originalRead = fs.readFileSync
    const read = mock.method(fs, 'readFileSync', (...args: Parameters<typeof originalRead>) => {
      if (args[0] === manifest) throw readError
      return originalRead(...args)
    })
    syncBuiltinESMExports()
    let failure: unknown
    try {
      pruneBundles({ directory, keep: 1 })
    } catch (error) {
      failure = error
    } finally {
      read.mock.restore()
      syncBuiltinESMExports()
    }
    assert.strictEqual(failure, readError)
    assert.isTrue(existsSync(unfinished))
    for (const name of names) assert.equal(verifyBundle(directory, name).name, name)
    acquireLock(directory).release()
  })

  test('cooperative prune preserves verified recovery points when SQLite reports an operational I/O error', async ({
    assert,
  }) => {
    const names = await createMany(3)
    const database = join(directory, names.at(-1)!, 'db.sqlite')
    const readError = Object.assign(new Error('integrity check I/O error'), {
      code: 'SQLITE_IOERR_READ',
    })
    const prototype = Database.prototype as {
      pragma(this: { name: string }, sql: string): unknown
    }
    const originalPragma = prototype.pragma
    prototype.pragma = function (sql) {
      if (this.name === database && sql === 'integrity_check') throw readError
      return originalPragma.call(this, sql)
    }
    const archive = new BackupArchive(directory)
    let failure: unknown
    try {
      await archive.pruneCooperatively({ keep: 1 })
    } catch (error) {
      failure = error
    } finally {
      prototype.pragma = originalPragma
    }
    assert.strictEqual(failure, readError)
    for (const name of names) assert.equal(verifyBundle(directory, name).name, name)
    acquireLock(directory).release()
  })

  test('preserves the verification error when the READY marker cannot be inspected', async ({
    assert,
  }) => {
    const [name] = await createMany(1)
    const marker = join(directory, name!, 'READY')
    const readError = Object.assign(new Error('READY metadata I/O error'), { code: 'EIO' })
    const originalStat = fs.statSync
    const stat = mock.method(fs, 'statSync', (...args: Parameters<typeof originalStat>) => {
      if (args[0] === marker) throw readError
      return originalStat(...args)
    })
    syncBuiltinESMExports()
    let failure: unknown
    try {
      pruneBundles({ directory, keep: 1 })
    } catch (error) {
      failure = error
    } finally {
      stat.mock.restore()
      syncBuiltinESMExports()
    }
    assert.strictEqual(failure, readError)
    assert.equal(verifyBundle(directory, name).name, name)
  })

  test('refuses while another process holds the lock and removes nothing', async ({ assert }) => {
    const names = await createMany(3)
    mkdirSync(join(directory, 'bak-utc-20010101-000000-000'))
    const holder = await startChild('lock', directory)
    try {
      assert.throws(() => pruneBundles({ directory, keep: 1 }), /locked/)
      assert.deepEqual(
        listBundles(directory).map((b) => b.name),
        names
      )
      assert.isTrue(existsSync(join(directory, 'bak-utc-20010101-000000-000')))
    } finally {
      await stopChild(holder)
    }
  }).timeout(20_000)

  test('waits for a different process to release the lock', async ({ assert }) => {
    await createMany(2)
    const holder = await startChild('lock', directory, '300')
    try {
      const started = performance.now()
      const result = pruneBundles({ directory, keep: 1, lockTimeoutMs: 5_000 })
      assert.lengthOf(result.removed, 1)
      assert.isAtLeast(performance.now() - started, 100)
    } finally {
      await stopChild(holder)
    }
  }).timeout(20_000)

  test('refuses promptly at the copy boundary of a backup on the same event loop', async ({
    assert,
  }) => {
    const [oldest] = await createMany(1)
    const alias = join(root, 'archive-alias')
    symlinkSync(directory, alias)
    let refused: unknown
    let elapsed = Infinity
    using stepHook = new InternalHooks()
    stepHook.onStep((step) => {
      if (step !== 'create:copying') return
      const started = performance.now()
      try {
        pruneBundles({ directory: alias, keep: 1, lockTimeoutMs: 2_000 })
      } catch (error) {
        refused = error
      } finally {
        elapsed = performance.now() - started
      }
    })
    await createMany(1)
    assert.propertyVal(refused as object, 'code', 'E_BACKUP_LOCKED')
    assert.isBelow(elapsed, 1_000)
    assert.deepEqual(pruneBundles({ directory, keep: 1 }).removed, [oldest])
  })

  const pruneWithFailures = (
    primary?: { error: unknown },
    rollbackError = new Error('lock rollback failed')
  ) => {
    const prototype = Database.prototype as {
      exec: (this: { name: string }, sql: string) => unknown
    }
    const originalExec = prototype.exec
    prototype.exec = function (sql) {
      if (this.name === join(directory, '.backup.lock') && sql === 'ROLLBACK') throw rollbackError
      return originalExec.call(this, sql)
    }
    using listingHook = new InternalHooks()
    if (primary) {
      listingHook.onStep((step) => {
        if (step === 'list:read') throw primary.error
      })
    }
    let failure: unknown
    try {
      pruneBundles({ directory, keep: 1 })
    } catch (error) {
      failure = error
    } finally {
      prototype.exec = originalExec
    }
    acquireLock(directory).release()
    return { failure, rollbackError }
  }

  test('keeps the listing error and attaches rollback failure', ({ assert }) => {
    mkdirSync(directory, { mode: 0o700 })
    const primary = new Error('directory listing failed')
    const { failure, rollbackError } = pruneWithFailures({ error: primary })
    assert.strictEqual((failure as AggregateError).cause, primary)
    assert.deepEqual((failure as AggregateError).errors, [primary, rollbackError])
    assert.deepEqual(BackupErrorDetails.get(failure)?.resourceCleanupErrors, [rollbackError])
  })

  test('keeps both failures when pruning throws a non-Error', ({ assert }) => {
    mkdirSync(directory, { mode: 0o700 })
    const { failure, rollbackError } = pruneWithFailures({ error: undefined })
    assert.instanceOf(failure, AggregateError)
    assert.deepEqual((failure as AggregateError).errors, [undefined, rollbackError])
    assert.deepEqual(BackupErrorDetails.get(failure)?.resourceCleanupErrors, [rollbackError])
  })

  test('reports a listing failure even when lock release succeeds', ({ assert }) => {
    mkdirSync(directory, { mode: 0o700 })
    const primary = new Error('directory listing failed')
    using stepHook = new InternalHooks()
    stepHook.onStep((step) => {
      if (step === 'list:read') throw primary
    })
    assert.throws(() => pruneBundles({ directory, keep: 1 }), /directory listing failed/)
    acquireLock(directory).release()
  })

  test('reports a release-only failure', ({ assert }) => {
    mkdirSync(directory, { mode: 0o700 })
    const { failure, rollbackError } = pruneWithFailures()
    assert.strictEqual(failure, rollbackError)
  })

  test('retains observed removals and the original archive sync error', async ({ assert }) => {
    const [oldest, newest] = await createMany(2)
    const syncError = new Error('final archive sync failed')
    const restoreSync = failDirectorySync(directory, syncError)
    let failure: unknown
    try {
      pruneBundles({ directory, keep: 1 })
    } catch (error) {
      failure = error
    } finally {
      restoreSync()
    }
    assert.strictEqual(failure, syncError)
    assert.deepEqual(BackupErrorDetails.get(failure)?.pruneProgress, {
      removed: [oldest],
      abandoned: [],
      failed: [],
      archiveSyncFailed: true,
    })
    assert.isFalse(existsSync(join(directory, oldest!)))
    assert.isTrue(existsSync(join(directory, newest!)))
    acquireLock(directory).release()
  })

  test('records pruning progress without wrapping or mutating a frozen aggregate', async ({
    assert,
  }) => {
    const [oldest] = await createMany(2)
    const primary = Object.freeze(new AggregateError([new Error('Victor Stone removal failed')]))
    using failureHook = new InternalHooks()
    failureHook.onStep((step) => {
      if (step === 'prune:unpublished') throw primary
    })
    let failure: unknown
    try {
      pruneBundles({ directory, keep: 1 })
    } catch (error) {
      failure = error
    }
    assert.strictEqual(failure, primary)
    assert.isFalse(Object.hasOwn(primary, 'pruneProgress'))
    assert.deepEqual(BackupErrorDetails.get(failure)?.pruneProgress, {
      removed: [],
      abandoned: [],
      failed: [],
      archiveSyncFailed: false,
    })
    assert.isFalse(existsSync(join(directory, oldest!, 'READY')))
    const previous = BackupErrorDetails.get(failure)?.pruneProgress
    failureHook[Symbol.dispose]()
    const restoreSync = failDirectorySync(directory, primary)
    try {
      assert.throws(() => pruneBundles({ directory, keep: 1 }), AggregateError)
    } finally {
      restoreSync()
    }
    assert.deepEqual(previous?.abandoned, [])
    assert.deepEqual(BackupErrorDetails.get(primary)?.pruneProgress?.abandoned, [oldest])
    assert.isTrue(BackupErrorDetails.get(primary)?.pruneProgress?.archiveSyncFailed)
    acquireLock(directory).release()
  })

  test('reports a non-error prune failure with progress without coercing the thrown value', async ({
    assert,
  }) => {
    const [oldest] = await createMany(2)
    const primary = {
      [Symbol.toPrimitive]() {
        throw new Error('Victor Stone failure was coerced')
      },
    }
    using hooks = new InternalHooks()
    hooks.onStep((step) => {
      if (step === 'prune:unpublished') throw primary
    })

    let failure: unknown
    try {
      pruneBundles({ directory, keep: 1 })
    } catch (error) {
      failure = error
    }
    assert.instanceOf(failure, E_BACKUP_PRUNE_FAILURE)
    assert.strictEqual((failure as Error).cause, primary)
    assert.deepEqual(BackupErrorDetails.get(failure)?.pruneProgress, {
      removed: [],
      abandoned: [],
      failed: [],
      archiveSyncFailed: false,
    })
    assert.isFalse(existsSync(join(directory, oldest!, 'READY')))
    acquireLock(directory).release()
  })

  test('retains removals and per-item errors after lock release fails', async ({ assert }) => {
    const [oldest, newest] = await createMany(2)
    const abandoned = 'bak-utc-20010101-000000-001'
    const interrupted = 'bak-utc-20010101-000000-002'
    mkdirSync(join(directory, abandoned))
    mkdirSync(join(directory, interrupted))
    using stepHook = new InternalHooks()
    stepHook.onStep((step, name) => {
      if (step === 'prune:unpublished' && name === interrupted) {
        throw Object.assign(new Error('remove failed'), { code: 'EACCES' })
      }
    })
    const frozenRollbackError = Object.freeze(new Error('lock rollback failed'))
    const { failure } = pruneWithFailures(undefined, frozenRollbackError)
    assert.strictEqual(failure, frozenRollbackError)
    const details = BackupErrorDetails.get(failure)
    const progress = details?.pruneProgress
    assert.deepEqual(progress, {
      removed: [oldest],
      abandoned: [abandoned],
      failed: [{ name: interrupted, reason: 'Error: remove failed' }],
      archiveSyncFailed: false,
    })
    assert.isTrue(Object.isFrozen(details))
    assert.isTrue(Object.isFrozen(progress))
    assert.isTrue(Object.isFrozen(progress?.removed))
    assert.isTrue(Object.isFrozen(progress?.abandoned))
    assert.isTrue(Object.isFrozen(progress?.failed))
    assert.isTrue(Object.isFrozen(progress?.failed[0]))
    assert.isFalse(Reflect.set(progress!.failed[0], 'reason', 'altered'))
    assert.isFalse(existsSync(join(directory, oldest!)))
    assert.isTrue(existsSync(join(directory, newest!)))
    assert.isFalse(existsSync(join(directory, abandoned)))
    assert.isTrue(existsSync(join(directory, interrupted)))
  })

  test('configured prune protects a live file in an unfinished bundle', async ({ assert }) => {
    const unfinished = join(directory, 'bak-utc-20010101-000000-000')
    mkdirSync(unfinished, { recursive: true })
    const source = join(unfinished, 'live.db')
    makeLiveDatabase(source).close()
    const alias = join(root, 'live-alias.db')
    symlinkSync(source, alias)
    const service = new SqliteBackup(defineConfig({ directory }), {
      connection: 'sqlite',
      connections: { sqlite: { client: 'better-sqlite3', connection: { filename: alias } } },
    })
    let refused: unknown
    try {
      service.prune()
    } catch (error) {
      refused = error
    }
    assert.propertyVal(refused as object, 'code', 'E_BACKUP_UNSAFE')
    await assert.rejects(() => service.pruneCooperatively(), errors.E_BACKUP_UNSAFE)
    assert.isTrue(existsSync(source))
  })

  test('configured prune works without a configured file source', async ({ assert }) => {
    const names = await createMany(2)
    const service = new SqliteBackup(defineConfig({ directory }), undefined)
    assert.deepEqual(service.prune({ keep: 1 }).removed, names.slice(0, 1))
  })

  test('configured async prune waits for the current lock holder and uses the configured keep', async ({
    assert,
  }) => {
    const names = await createMany(3)
    const service = new SqliteBackup({ directory, keep: 2, lockTimeoutMs: 2_000 }, undefined)
    const holder = acquireLock(directory)
    const pruning = service.pruneCooperatively()
    // The holder must be released by the same event loop that started pruning.
    await setImmediate()
    try {
      assert.deepEqual(
        listBundles(directory).map(({ name }) => name),
        names
      )
    } finally {
      holder.release()
    }

    assert.deepEqual(await pruning, { removed: names.slice(0, 1), abandoned: [], failed: [] })
    assert.deepEqual(
      listBundles(directory).map(({ name }) => name),
      names.slice(1)
    )
  })

  for (const code of ['EACCES', 'EIO']) {
    test(`syncs a publication removed before recursive removal reports ${code}`, async ({
      assert,
    }) => {
      const [oldest, next, retained] = await createMany(3)
      const oldestPath = join(directory, oldest!)
      const marker = join(oldestPath, 'READY')
      const removalError = Object.assign(new Error('Victor Stone removal failed'), { code })
      const syncs: string[] = []
      const originalRm = fs.rmSync
      const rm = mock.method(fs, 'rmSync', (...args: Parameters<typeof originalRm>) => {
        if (args[0] === oldestPath) throw removalError
        originalRm(...args)
      })
      syncBuiltinESMExports()
      using durabilityHook = new InternalHooks()
      durabilityHook.onDurability((event, path) => {
        if (event === 'sync') syncs.push(path)
      })
      try {
        if (code === 'EACCES') {
          const result = pruneBundles({ directory, keep: 2 })
          assert.deepEqual(result.removed, [])
          assert.deepEqual(result.failed, [
            { name: oldest, reason: 'Error: Victor Stone removal failed' },
          ])
        } else {
          let failure: unknown
          try {
            pruneBundles({ directory, keep: 1 })
          } catch (error) {
            failure = error
          }
          assert.strictEqual(failure, removalError)
          assert.deepEqual(BackupErrorDetails.get(failure)?.pruneProgress, {
            removed: [],
            abandoned: [],
            failed: [],
            archiveSyncFailed: false,
          })
        }
        assert.deepEqual(syncs, [oldestPath, directory])
        assert.isFalse(existsSync(marker))
        assert.isTrue(existsSync(oldestPath))
        assert.equal(verifyBundle(directory, next).name, next)
        assert.equal(verifyBundle(directory, retained).name, retained)
        acquireLock(directory).release()
      } finally {
        rm.mock.restore()
        syncBuiltinESMExports()
      }
    })
  }

  for (const [kind, primary] of [
    ['a frozen', Object.freeze(new Error('Victor Stone deletion failed'))],
    ['an aggregate', new AggregateError([new Error('Victor Stone deletion failed')])],
  ] as const) {
    test(`retains ${kind} deletion failure before an archive fsync failure`, async ({ assert }) => {
      const [oldest] = await createMany(2)
      const syncError = new Error('Victor Stone archive fsync failed')
      const restoreSync = failDirectorySync(directory, syncError)
      using stepHook = new InternalHooks()
      stepHook.onStep((step) => {
        if (step === 'prune:unpublished') throw primary
      })
      try {
        let failure: unknown
        try {
          pruneBundles({ directory, keep: 1 })
        } catch (error) {
          failure = error
        }
        assert.instanceOf(failure, AggregateError)
        assert.notStrictEqual(failure, primary)
        assert.deepEqual((failure as AggregateError).errors, [primary, syncError])
        assert.deepEqual(BackupErrorDetails.get(failure)?.pruneProgress, {
          removed: [],
          abandoned: [],
          failed: [],
          archiveSyncFailed: true,
        })
        assert.isFalse(existsSync(join(directory, oldest!, 'READY')))
      } finally {
        restoreSync()
      }
      acquireLock(directory).release()
    })
  }

  test('reports removal failures instead of throwing', async ({ assert }) => {
    const [oldest] = await createMany(2)
    chmodSync(join(directory, oldest!), 0o500)
    try {
      const result = pruneBundles({ directory, keep: 1 })
      assert.deepEqual(
        result.failed.map((f) => f.name),
        [oldest]
      )
      assert.deepEqual(result.removed, [])
    } finally {
      chmodSync(join(directory, oldest!), 0o700)
    }
  })

  test('rejects keep < 1 and refuses a missing directory', async ({ assert }) => {
    mkdirSync(directory)
    assert.throws(() => pruneBundles({ directory, keep: 0 }), /keep/)
    const lock = acquireLock(directory)
    lock.release()
    assert.throws(() => pruneBundles({ directory: join(root, 'none'), keep: 1 }), /missing/)
  })
})
