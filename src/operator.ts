import { existsSync, lstatSync } from 'node:fs'
import { InvalidArgumentsException, RuntimeException } from '@adonisjs/core/exceptions'
import type { Database } from '@adonisjs/lucid/database'
import { E_BACKUP_LOCKED, E_BACKUP_OPERATOR_CLEANUP, E_BACKUP_SOURCE } from './errors.ts'
import type { NativeDatabase } from './native.ts'
import { normalizeConfiguredSqliteFilename } from './source.ts'

type Handle = NativeDatabase & { open: boolean; __knex__disposed?: boolean }
type Pool = {
  constructor: new (options: Record<string, unknown>) => Pool
  acquireTimeoutMillis: number
  release(handle: Handle): boolean
  numUsed(): number
  destroy(): Promise<unknown>
  on(event: string, listener: (...args: unknown[]) => void): void
  removeListener(event: string, listener: (...args: unknown[]) => void): void
}
type Client = {
  pool: Pool
  config: { pool?: { validate?: (handle: Handle) => boolean | Promise<boolean> } }
  acquireConnection(): Promise<Handle>
}
type ManagedClient = { client: { pool?: Pool }; destroy(): Promise<void> }
type Managed = {
  on(event: string, listener: (...args: unknown[]) => void): void
  removeListener(event: string, listener: (...args: unknown[]) => void): void
  client?: ManagedClient
  readClient?: ManagedClient
}
type Manager = {
  connections?: Map<string, { connection?: Managed }>
  close(name: string, release?: boolean): Promise<void>
  closeAll(): Promise<void>
}

type Checkout = { handle: Handle; client: Client; owner: Pool }
type OperatorLease =
  | { phase: 'idle' }
  | ({ phase: 'handle_acquired' } & Checkout)
  | ({ phase: 'exclusive_locked' } & Checkout)
  | ({ phase: 'pool_swapped'; loan: Pool } & Checkout)
  | { phase: 'restored_to_owner'; handle: Handle; owner: Pool }
  | { phase: 'closing_all'; handle: Handle; owner: Pool }
  | { phase: 'settled' }

type Confirmation = { state: 'unconfirmed' } | { state: 'confirmed' }
type Loan =
  { state: 'available' } | { state: 'lent' } | { state: 'validation_failed'; error: Error }

/**
 * Access to the primary SQLite connection for a stopped-server operator command.
 *
 * @example
 * ```ts
 * import { OperatorDatabase } from '@kevinjohn/adonisjs-sqlite-backup'
 * import db from '@adonisjs/lucid/services/db'
 *
 * const operator = new OperatorDatabase(db)
 * operator.databasePath(this.confirmServerStopped)
 * await operator.run(async () => {
 *   await db.from('items').where('id', 1).update({ body: 'repaired' })
 * })
 * ```
 */
export class OperatorDatabase {
  static #activeOperators = new WeakSet<Database>()
  #database: Database
  #confirmation: Confirmation = { state: 'unconfirmed' }

  constructor(database: Database) {
    this.#database = database
  }

  /**
   * Checks that a stopped-server operator command may open the primary connection, and returns the
   * database file it uses. Call it before opening any connection.
   * @throws InvalidArgumentsException `Refusing without --confirm-server-stopped` when the operator has not confirmed.
   * @throws InvalidArgumentsException when the primary connection is not better-sqlite3 with a pool of one.
   * @throws E_BACKUP_SOURCE when the database is in memory or is not an existing regular file.
   *
   * @example
   * ```ts
   * const livePath = operator.databasePath(true)
   * ```
   */
  databasePath(confirmServerStopped: boolean): string {
    this.#confirmation = { state: 'unconfirmed' }
    if (confirmServerStopped !== true)
      throw new InvalidArgumentsException('Refusing without --confirm-server-stopped')
    const config = this.#database.getRawConnection(this.#database.primaryConnectionName)?.config
    if (config?.client !== 'better-sqlite3' || config.pool?.max !== 1) {
      throw new InvalidArgumentsException(
        'Operator commands require the configured single-connection SQLite pool'
      )
    }
    const configuredFilename = (config.connection as { filename?: unknown } | undefined)?.filename
    const path =
      typeof configuredFilename === 'string'
        ? normalizeConfiguredSqliteFilename(configuredFilename, config.client)
        : ''
    if (
      !path ||
      path === ':memory:' ||
      /^file:/i.test(path) ||
      !existsSync(path) ||
      !lstatSync(path).isFile()
    ) {
      throw new E_BACKUP_SOURCE('Operator commands require an existing on-disk database')
    }
    this.#confirmation = { state: 'confirmed' }
    return path
  }

  /**
   * Run on the primary connection's pinned native handle. Once the SQLite lock is acquired,
   * teardown attempts to close all managed Lucid connections. The callback must finish its
   * transactions and leave the handle open; a transaction it leaves open is rolled back and
   * reported. Call `databasePath(confirmServerStopped)` first.
   * One confirmation covers one locked run: acquiring the lock consumes it, so a later call needs
   * `databasePath(true)` again. A run that fails before the lock is acquired keeps it for a retry.
   * Concurrent calls on the same Database are refused before cleanup ownership is taken.
   * Only SQLITE_BUSY during exclusive-lock acquisition receives stopped-server advice; other
   * failures retain their meaning. An isolated work or cleanup failure is thrown unchanged. When
   * both fail, AggregateError contains the work failure first and cleanup failures in observation
   * order.
   *
   * @example
   * ```ts
   * operator.databasePath(confirmServerStopped)
   * const bundle = await operator.run(async (database) => {
   *   archive.prepareDirectory()
   *   return archive.create({ source: { database } })
   * })
   * ```
   * @throws InvalidArgumentsException when databasePath(true) has not completed since the last locked run.
   * @throws E_BACKUP_OPERATOR_CLEANUP when a managed pool fails to complete teardown silently, or
   * the primary handle remains open after its pool cleanup completes.
   * @throws RuntimeException when the callback leaves a transaction open; teardown rolls it back.
   * @throws AggregateError when operator work and cleanup both fail, or when multiple cleanup steps fail.
   */
  async run<T>(run: (connection: NativeDatabase) => Promise<T>): Promise<T> {
    if (this.#confirmation.state !== 'confirmed')
      throw new InvalidArgumentsException(
        'Call databasePath(true) to confirm the server is stopped'
      )
    if (OperatorDatabase.#activeOperators.has(this.#database))
      throw new RuntimeException('An operator command is already using this database')
    OperatorDatabase.#activeOperators.add(this.#database)
    try {
      return await runOperatorDatabase(this.#database, run, () => {
        this.#confirmation = { state: 'unconfirmed' }
      })
    } finally {
      OperatorDatabase.#activeOperators.delete(this.#database)
    }
  }
}

function acquireExclusiveLock(handle: Handle): void {
  handle.pragma('busy_timeout = 0')
  handle.pragma('locking_mode = EXCLUSIVE')
  try {
    handle.exec('BEGIN EXCLUSIVE; COMMIT')
  } catch (error) {
    if (
      error instanceof Error &&
      /^SQLITE_BUSY(?:_|$)/.test((error as Error & { code?: string }).code ?? '')
    ) {
      throw new E_BACKUP_LOCKED('Another process holds this database; stop the server and retry', {
        cause: error,
      })
    }
    throw error
  }
}

function createLoanPool({ handle, client, owner }: Checkout): Pool {
  let loan: Loan = { state: 'available' }
  const validate = client.config.pool?.validate
  return new owner.constructor({
    min: 1,
    max: 1,
    acquireTimeoutMillis: owner.acquireTimeoutMillis,
    propagateCreateError: true,
    create: async () => {
      switch (loan.state) {
        case 'validation_failed':
          throw loan.error
        case 'lent':
          throw new RuntimeException('Operator database handle is no longer available')
        case 'available':
          loan = { state: 'lent' }
          return handle
      }
    },
    destroy: async () => {},
    validate: async (candidate: Handle) => {
      if (candidate !== handle || !candidate.open || candidate.__knex__disposed) return false
      if (!validate) return true
      try {
        return await validate(candidate)
      } catch (error) {
        loan = {
          state: 'validation_failed',
          error: new RuntimeException('Operator database handle is no longer available', {
            cause: error,
          }),
        }
        return false
      }
    },
  })
}

function releaseCheckout(owner: Pool, handle: Handle, errors: unknown[]): void {
  try {
    if (!owner.release(handle))
      errors.push(new RuntimeException('Operator database owner refused the handle release'))
  } catch (error) {
    errors.push(error)
  }
}

function closeCheckout(handle: Handle, errors: unknown[]): void {
  try {
    handle.close()
  } catch (error) {
    errors.push(error)
  }
}

type PoolTeardown = {
  pool: Pool
  roles: string[]
  state: 'pending' | 'completed' | 'rejected'
  rejection?: { error: unknown }
}

/**
 * Lucid emits connection-level errors for both Knex clients. Observe each Knex rejection
 * at its source to associate it with the correct pool, even when either pool omits completion.
 */
function observeClientDestroy(
  client: ManagedClient,
  recordRejection: (error: unknown) => void
): () => void {
  // Knex 3 installs its public methods as configurable own properties on the callable instance;
  // restore an inherited method by removing the wrapper instead.
  const descriptor = Object.getOwnPropertyDescriptor(client, 'destroy')
  const destroy = client.destroy
  Object.defineProperty(client, 'destroy', {
    configurable: true,
    value: async () => {
      try {
        await destroy.call(client)
      } catch (error) {
        recordRejection(error)
        throw error
      }
    },
  })
  return () => {
    if (descriptor) Object.defineProperty(client, 'destroy', descriptor)
    else Reflect.deleteProperty(client, 'destroy')
  }
}

/** Keep cleanup observation active until every close started by Lucid has settled. */
async function closeAllAndWait(manager: Manager, errors: unknown[]): Promise<boolean> {
  const descriptor = Object.getOwnPropertyDescriptor(manager, 'close')
  const close = manager.close
  const started: Promise<void>[] = []
  const closeFailures: unknown[] = []

  manager.close = (name, release) => {
    const closing = close.call(manager, name, release)
    started.push(
      closing.catch((error) => {
        closeFailures.push(error)
        errors.push(error)
      })
    )
    return closing
  }
  try {
    await manager.closeAll()
  } catch (error) {
    // closeAll uses Promise.all; its first rejection may already have been recorded by close.
    if (!closeFailures.some((failure) => Object.is(failure, error))) errors.push(error)
    return false
  } finally {
    await Promise.all(started)
    if (descriptor) Object.defineProperty(manager, 'close', descriptor)
    else Reflect.deleteProperty(manager, 'close')
  }
  return true
}

async function closeManagedConnections(
  db: Database,
  { handle, owner }: Extract<OperatorLease, { phase: 'closing_all' }>,
  errors: unknown[]
): Promise<void> {
  const manager = db.manager as unknown as Manager
  const stopObserving: Array<() => void> = []
  const captured: Array<{ name: string; pools: PoolTeardown[] }> = []
  let primaryCleanupObserved = false
  let closeAllStarted = false
  try {
    for (const [name, entry] of manager.connections ?? []) {
      const connection = entry.connection
      if (!connection) continue
      const pools: PoolTeardown[] = []
      captured.push({ name, pools })
      // Lucid closes the clients of one connection in sequence and re-emits each rejection.
      let rejectedPool: PoolTeardown | undefined
      const recordDisconnectError = (error: unknown) => {
        if (rejectedPool?.rejection && Object.is(rejectedPool.rejection.error, error)) {
          rejectedPool.rejection = undefined
          rejectedPool = undefined
          return
        }
        errors.push(error)
      }
      connection.on('disconnect:error', recordDisconnectError)
      stopObserving.push(() => connection.removeListener('disconnect:error', recordDisconnectError))
      const observedClients = new Set<ManagedClient>()
      for (const [role, client] of [
        ['write', connection.client],
        ['read', connection.readClient],
      ] as const) {
        const pool = client?.client.pool
        if (!pool) continue
        let teardown = pools.find((item) => item.pool === pool)
        if (!teardown) {
          const state: PoolTeardown = { pool, roles: [], state: 'pending' }
          teardown = state
          pools.push(state)
          const recordPoolDestroyFailure = (_id: unknown, _resource: unknown, error: unknown) => {
            errors.push(error)
            if (pool === owner) primaryCleanupObserved = true
          }
          const recordPoolDestroyed = () => {
            state.state = 'completed'
            // Lucid clears connection listeners when each pool completes.
            connection.removeListener('disconnect:error', recordDisconnectError)
            connection.on('disconnect:error', recordDisconnectError)
          }
          pool.on('destroyFail', recordPoolDestroyFailure)
          pool.on('poolDestroySuccess', recordPoolDestroyed)
          stopObserving.push(() => pool.removeListener('destroyFail', recordPoolDestroyFailure))
          stopObserving.push(() => pool.removeListener('poolDestroySuccess', recordPoolDestroyed))
        }
        teardown.roles.push(role)
        if (!observedClients.has(client)) {
          observedClients.add(client)
          const state = teardown
          stopObserving.push(
            observeClientDestroy(client, (error) => {
              if (state.state === 'pending') state.state = 'rejected'
              state.rejection = { error }
              rejectedPool = state
              errors.push(error)
              if (pool === owner) primaryCleanupObserved = true
            })
          )
        }
      }
    }
    closeAllStarted = true
    if (!(await closeAllAndWait(manager, errors))) primaryCleanupObserved = true
    for (const { name, pools } of captured) {
      const pending = pools.filter((item) => item.state === 'pending')
      if (pending.length) {
        errors.push(
          new E_BACKUP_OPERATOR_CLEANUP(
            name,
            pending.flatMap((item) => item.roles)
          )
        )
      }
      if (pools.some((item) => item.pool === owner && item.state !== 'completed')) {
        primaryCleanupObserved = true
      }
    }
  } catch (error) {
    primaryCleanupObserved = true
    errors.push(error)
    if (!closeAllStarted) await closeAllAndWait(manager, errors)
  } finally {
    for (const stop of stopObserving) stop()
  }
  if (handle.open) {
    if (!primaryCleanupObserved)
      errors.push(new E_BACKUP_OPERATOR_CLEANUP(db.primaryConnectionName, ['write']))
    closeCheckout(handle, errors)
  }
}

/**
 * @throws AggregateError when work and cleanup both fail, or when multiple cleanup steps fail.
 */
async function runOperatorDatabase<T>(
  db: Database,
  run: (connection: NativeDatabase) => Promise<T>,
  onLocked: () => void
): Promise<T> {
  const errors: unknown[] = []
  let result!: T
  let lease: OperatorLease = { phase: 'idle' }
  try {
    const client = db.connection().getWriteClient().client as unknown as Client
    const owner = client.pool
    if (!owner) throw new RuntimeException('Operator command requires an initialized SQLite pool')
    const handle = await client.acquireConnection()
    lease = { phase: 'handle_acquired', handle, client, owner }
    acquireExclusiveLock(handle)
    lease = { ...lease, phase: 'exclusive_locked' }
    onLocked()
    const loan = createLoanPool(lease)
    client.pool = loan
    lease = { ...lease, phase: 'pool_swapped', loan }
    result = await run(handle)
  } catch (error) {
    errors.push(error)
  }

  if (lease.phase === 'pool_swapped') {
    try {
      // Closing the handle below rolls an open transaction back. A Knex transaction also keeps
      // its connection until commit or rollback, so the loan pool would wait for it forever.
      if (lease.handle.inTransaction) {
        errors.push(
          new RuntimeException('Operator callback left a transaction open; it was rolled back')
        )
        if (lease.loan.numUsed() > 0) lease.loan.release(lease.handle)
      }
      await lease.loan.destroy()
    } catch (error) {
      errors.push(error)
    }
    lease.client.pool = lease.owner
    lease = { phase: 'restored_to_owner', handle: lease.handle, owner: lease.owner }
  }
  if (lease.phase === 'exclusive_locked' || lease.phase === 'restored_to_owner') {
    releaseCheckout(lease.owner, lease.handle, errors)
    lease = { phase: 'closing_all', handle: lease.handle, owner: lease.owner }
    await closeManagedConnections(db, lease, errors)
    lease = { phase: 'settled' }
  }
  if (lease.phase === 'handle_acquired') {
    // A failed lock attempt may leave altered pragmas or an open transaction on this checkout.
    // Retire that handle while leaving the owning and unrelated pools available.
    lease.handle.__knex__disposed = true
    closeCheckout(lease.handle, errors)
    releaseCheckout(lease.owner, lease.handle, errors)
    lease = { phase: 'settled' }
  }
  if (errors.length > 1) throw new AggregateError(errors, 'Operator database cleanup failed')
  if (errors.length === 1) throw errors[0]
  return result
}
