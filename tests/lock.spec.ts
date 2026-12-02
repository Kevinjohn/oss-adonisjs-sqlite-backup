import { InvalidArgumentsException } from '@adonisjs/core/exceptions'
import { test } from '@japa/runner'
import { errors } from '../index.ts'
// @ts-expect-error better-sqlite3 does not publish declarations
import Database from 'better-sqlite3'
import { once } from 'node:events'
import { linkSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BackupErrorDetails } from '../src/errors.ts'
import { acquireLock, waitForArchiveLock } from '../src/lock.ts'
import { startChild, stopChild, createTemporaryRoot } from './helpers.ts'

test.group('Directory lock', () => {
  test('rejects unsupported timeout before touching the lock path', ({ assert }) => {
    assert.throws(
      () => acquireLock('/missing/lock/root', 2_147_483_648),
      InvalidArgumentsException,
      /2147483647/
    )
  })

  test('damaged multiply linked lock cannot truncate its alias', ({ assert }) => {
    const { root, cleanup } = createTemporaryRoot()
    const alias = join(root, 'alias')
    const lockPath = join(root, '.backup.lock')
    try {
      writeFileSync(alias, 'keep these bytes')
      linkSync(alias, lockPath)
      assert.throws(() => acquireLock(root), /singly linked regular file/)
      assert.equal(readFileSync(alias, 'utf8'), 'keep these bytes')
    } finally {
      cleanup()
    }
  })
  test('a second holder in the same process is refused until release', async ({ assert }) => {
    const { root, cleanup } = createTemporaryRoot()
    try {
      const first = acquireLock(root)
      assert.throws(() => acquireLock(root), errors.E_BACKUP_LOCKED, /locked/)
      first.release()
      first.release()
      acquireLock(root).release()
    } finally {
      cleanup()
    }
  })

  test('an abandoned holder can be collected and replaced', async ({ assert }) => {
    const { root, cleanup } = createTemporaryRoot()
    const directory = join(root, 'kendra-saunders')
    mkdirSync(directory)
    try {
      const child = await startChild('abandoned-lock', directory)
      try {
        if (child.exitCode === null && child.signalCode === null) await once(child, 'close')
        assert.strictEqual(child.exitCode, 0)
      } finally {
        await stopChild(child)
      }
    } finally {
      cleanup()
    }
  })

  test('release attempts close after rollback fails and can be retried after close fails', ({
    assert,
  }) => {
    const { root, cleanup } = createTemporaryRoot()
    const prototype = Database.prototype as {
      exec: (this: { name: string }, sql: string) => unknown
      close: (this: { name: string }) => void
    }
    const originalExec = prototype.exec
    const originalClose = prototype.close
    let failClose = true
    const lock = acquireLock(root)
    prototype.exec = function (sql) {
      if (this.name.endsWith('/.backup.lock') && sql === 'ROLLBACK')
        throw new Error('rollback failed')
      return originalExec.call(this, sql)
    }
    prototype.close = function () {
      if (this.name.endsWith('/.backup.lock') && failClose) throw new Error('close failed')
      originalClose.call(this)
    }
    try {
      let error: unknown
      try {
        lock.release()
      } catch (caught) {
        error = caught
      }
      assert.match(String((error as AggregateError).cause), /rollback failed/)
      assert.match(
        String(BackupErrorDetails.get(error)?.resourceCleanupErrors?.[0]),
        /close failed/
      )
      prototype.exec = originalExec
      failClose = false
      lock.release()
      acquireLock(root).release()
    } finally {
      prototype.exec = originalExec
      prototype.close = originalClose
      try {
        lock.release()
      } finally {
        cleanup()
      }
    }
  })

  test('after rollback succeeds, release retries close without affecting a new holder', ({
    assert,
  }) => {
    const { root, cleanup } = createTemporaryRoot()
    const directory = join(root, 'ted-kord')
    mkdirSync(directory)
    type Handle = { name: string }
    const prototype = Database.prototype as {
      exec: (this: Handle, sql: string) => unknown
      close: (this: Handle) => void
    }
    const { exec, close } = prototype
    const first = acquireLock(directory)
    const closeFailure = new Error('first close failed')
    let firstHandle: Handle | undefined
    let rollbacks = 0
    let second: ReturnType<typeof acquireLock> | undefined
    prototype.exec = function (sql) {
      if (sql === 'ROLLBACK' && this.name === join(directory, '.backup.lock')) rollbacks++
      return exec.call(this, sql)
    }
    prototype.close = function () {
      firstHandle = this
      throw closeFailure
    }
    try {
      assert.throws(() => first.release(), closeFailure.message)
      const rolledBackHandle = firstHandle
      prototype.close = function () {
        assert.strictEqual(this, rolledBackHandle)
        close.call(this)
      }
      second = acquireLock(directory)
      first.release()
      first.release()
      assert.equal(rollbacks, 1)
      assert.throws(
        () => acquireLock(directory, 50),
        errors.E_BACKUP_LOCKED,
        /is locked by an operation on this event loop/
      )
    } finally {
      prototype.exec = exec
      prototype.close = close
      try {
        if (firstHandle) close.call(firstHandle)
        else first.release()
      } finally {
        second?.release()
        cleanup()
      }
    }
  })

  test('release retains falsy rollback and close failures', ({ assert }) => {
    const { root, cleanup } = createTemporaryRoot()
    const prototype = Database.prototype as {
      exec: (this: { name: string }, sql: string) => unknown
      close: (this: { name: string }) => void
    }
    const originalExec = prototype.exec
    const originalClose = prototype.close
    const lock = acquireLock(root)
    prototype.exec = function (sql) {
      if (this.name.endsWith('/.backup.lock') && sql === 'ROLLBACK') throw undefined
      return originalExec.call(this, sql)
    }
    prototype.close = function () {
      if (this.name.endsWith('/.backup.lock')) throw 0
      originalClose.call(this)
    }
    try {
      let failure: unknown
      try {
        lock.release()
        assert.fail('release should throw')
      } catch (error) {
        failure = error
      }
      assert.instanceOf(failure, AggregateError)
      assert.deepEqual((failure as AggregateError).errors, [undefined, 0])
    } finally {
      prototype.exec = originalExec
      prototype.close = originalClose
      try {
        lock.release()
      } finally {
        cleanup()
      }
    }
  })

  test('a single falsy rollback failure is still thrown after close succeeds', ({ assert }) => {
    const { root, cleanup } = createTemporaryRoot()
    const prototype = Database.prototype as {
      exec: (this: { name: string }, sql: string) => unknown
    }
    const originalExec = prototype.exec
    const lock = acquireLock(root)
    prototype.exec = function (sql) {
      if (this.name.endsWith('/.backup.lock') && sql === 'ROLLBACK') throw undefined
      return originalExec.call(this, sql)
    }
    try {
      let caught = false
      try {
        lock.release()
      } catch (error) {
        caught = true
        assert.isUndefined(error)
      }
      assert.isTrue(caught)
      lock.release()
      prototype.exec = originalExec
      acquireLock(root).release()
    } finally {
      prototype.exec = originalExec
      cleanup()
    }
  })

  test('failed acquisition retains a non-Error primary and close failure', ({ assert }) => {
    const { root, cleanup } = createTemporaryRoot()
    const prototype = Database.prototype as {
      exec: (this: { name: string }, sql: string) => unknown
      close: (this: { name: string }) => void
    }
    const originalExec = prototype.exec
    const originalClose = prototype.close
    let handle: { name: string } | undefined
    prototype.exec = function (sql) {
      if (this.name.endsWith('/.backup.lock') && sql === 'BEGIN EXCLUSIVE') throw false
      return originalExec.call(this, sql)
    }
    prototype.close = function () {
      if (this.name.endsWith('/.backup.lock')) {
        handle = this
        throw 0
      }
      originalClose.call(this)
    }
    try {
      let failure: unknown
      try {
        acquireLock(root)
        assert.fail('acquisition should throw')
      } catch (error) {
        failure = error
      }
      assert.instanceOf(failure, AggregateError)
      assert.deepEqual((failure as AggregateError).errors, [false, 0])
    } finally {
      prototype.exec = originalExec
      prototype.close = originalClose
      try {
        if (handle) originalClose.call(handle)
      } finally {
        cleanup()
      }
    }
  })

  test('failed acquisition attaches native close failure to the primary error', ({ assert }) => {
    const { root, cleanup } = createTemporaryRoot()
    const prototype = Database.prototype as {
      exec: (this: { name: string }, sql: string) => unknown
      close: (this: { name: string }) => void
    }
    const originalExec = prototype.exec
    const originalClose = prototype.close
    const primary = new Error('exclusive lock failed')
    const closeFailure = new Error('lock handle close failed')
    let handle: { name: string } | undefined
    prototype.exec = function (sql) {
      if (this.name.endsWith('/.backup.lock') && sql === 'BEGIN EXCLUSIVE') throw primary
      return originalExec.call(this, sql)
    }
    prototype.close = function () {
      if (this.name.endsWith('/.backup.lock')) {
        handle = this
        throw closeFailure
      }
      originalClose.call(this)
    }
    try {
      let failure: unknown
      try {
        acquireLock(root)
        assert.fail('acquisition should throw')
      } catch (error) {
        failure = error
      }
      assert.strictEqual((failure as AggregateError).cause, primary)
      assert.deepEqual((failure as AggregateError).errors, [primary, closeFailure])
      assert.deepEqual(BackupErrorDetails.get(failure)?.resourceCleanupErrors, [closeFailure])
    } finally {
      prototype.exec = originalExec
      prototype.close = originalClose
      try {
        if (handle) originalClose.call(handle)
      } finally {
        cleanup()
      }
    }
  })

  test('async acquisition preserves a busy error when contender close fails', async ({
    assert,
  }) => {
    const { root, cleanup } = createTemporaryRoot()
    const holder = await startChild('lock', root)
    const prototype = Database.prototype as {
      exec: (this: { name: string }, sql: string) => unknown
      close: (this: { name: string }) => void
    }
    const originalExec = prototype.exec
    const originalClose = prototype.close
    const closeError = new Error('contender close failed')
    let primaryError: Error | undefined
    let failedHandle: { name: string } | undefined
    let signalCloseAttempt!: () => void
    const closeAttempted = new Promise<void>((resolve) => {
      signalCloseAttempt = resolve
    })

    prototype.exec = function (sql) {
      try {
        return originalExec.call(this, sql)
      } catch (error) {
        if (this.name.endsWith('/.backup.lock') && sql === 'BEGIN EXCLUSIVE') {
          primaryError = error as Error
        }
        throw error
      }
    }
    prototype.close = function () {
      if (this.name.endsWith('/.backup.lock') && !failedHandle) {
        failedHandle = this
        signalCloseAttempt()
        throw closeError
      }
      originalClose.call(this)
    }

    let holderReleased = false
    let acquiredLock: ReturnType<typeof acquireLock> | undefined
    try {
      const acquisition = waitForArchiveLock(root, 5_000).then(
        (lock) => {
          acquiredLock = lock
          return { lock } as const
        },
        (error: unknown) => ({ error }) as const
      )

      await closeAttempted
      prototype.exec = originalExec
      prototype.close = originalClose
      await stopChild(holder)
      holderReleased = true

      const result = await acquisition
      assert.isUndefined('lock' in result ? result.lock : undefined)
      const failure = 'error' in result ? result.error : undefined
      assert.strictEqual((failure as AggregateError).cause, primaryError)
      assert.deepEqual((failure as AggregateError).errors, [primaryError, closeError])
      assert.equal((primaryError as Error & { code?: string }).code, 'SQLITE_BUSY')
      assert.deepEqual(BackupErrorDetails.get(failure)?.resourceCleanupErrors, [closeError])
    } finally {
      prototype.exec = originalExec
      prototype.close = originalClose
      try {
        if (!holderReleased) await stopChild(holder)
      } finally {
        try {
          acquiredLock?.release()
        } finally {
          try {
            if (failedHandle) originalClose.call(failedHandle)
          } finally {
            cleanup()
          }
        }
      }
    }
  }).timeout(20_000)

  test('another process holding the lock blocks; its death releases it', async ({ assert }) => {
    const { root, cleanup } = createTemporaryRoot()
    const holder = await startChild('lock', root)
    try {
      try {
        acquireLock(root)
        assert.fail('lock should be held by the child')
      } catch (error) {
        assert.equal((error as { code: string }).code, 'E_BACKUP_LOCKED')
      }
      await stopChild(holder, 'SIGKILL')
      acquireLock(root).release()
    } finally {
      await stopChild(holder)
      cleanup()
    }
  }).timeout(20_000)

  test('lockTimeoutMs waits for the holder', async ({ assert }) => {
    const { root, cleanup } = createTemporaryRoot()
    const holder = await startChild('lock', root, '300')
    try {
      const started = Date.now()
      acquireLock(root, 5000).release()
      assert.isAtLeast(Date.now() - started, 100)
    } finally {
      await stopChild(holder)
      cleanup()
    }
  }).timeout(20_000)

  test('async create wait yields for another process and bounds refusal', async ({ assert }) => {
    const { root, cleanup } = createTemporaryRoot()
    const holder = await startChild('lock', root, '300')
    try {
      const started = Date.now()
      await assert.rejects(() => waitForArchiveLock(root, 40), /locked/)
      assert.isBelow(Date.now() - started, 500)
      const waited = await waitForArchiveLock(root, 5_000)
      waited.release()
    } finally {
      await stopChild(holder)
      cleanup()
    }
  }).timeout(20_000)

  test('an unopenable lock path is E_BACKUP_UNSAFE; a damaged lock file is truncated and works', async ({
    assert,
  }) => {
    assert.throws(() => acquireLock('/nonexistent/dir/for/lock'), /cannot open lock file/)
    const { root, cleanup } = createTemporaryRoot()
    try {
      writeFileSync(join(root, '.backup.lock'), 'x'.repeat(4096))
      const held = acquireLock(root)
      assert.equal(statSync(join(root, '.backup.lock')).size, 0)
      assert.throws(() => acquireLock(root), errors.E_BACKUP_LOCKED, /locked/)
      held.release()
    } finally {
      cleanup()
    }
  })

  test('bounds damaged lock repair to one attempt and throws E_BACKUP_UNSAFE if still damaged', ({
    assert,
  }) => {
    const { root, cleanup } = createTemporaryRoot()
    const prototype = Database.prototype as {
      exec: (this: { name: string }, sql: string) => unknown
    }
    const originalExec = prototype.exec
    let attempts = 0
    prototype.exec = function (sql) {
      if (this.name.endsWith('/.backup.lock') && sql === 'BEGIN EXCLUSIVE') {
        attempts += 1
        const error = Object.assign(new Error('file is not a database'), {
          code: 'SQLITE_NOTADB',
        })
        throw error
      }
      return originalExec.call(this, sql)
    }
    try {
      assert.throws(
        () => acquireLock(root),
        errors.E_BACKUP_UNSAFE,
        /remained damaged after repair/
      )
      assert.equal(attempts, 2)
    } finally {
      prototype.exec = originalExec
      cleanup()
    }
  })
})
