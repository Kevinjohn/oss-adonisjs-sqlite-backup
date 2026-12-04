import { InvalidArgumentsException } from '@adonisjs/core/exceptions'
import { defineConfig } from './define_config.ts'
import { createBundle, listBundles, verifyBundle } from './bundles.ts'
import { prepareDirectory } from './directory.ts'
import { E_BACKUP_DISABLED, E_BACKUP_SOURCE } from './errors.ts'
import type { NativeDatabase } from './native.ts'
import { resolveFilesystemPath } from './paths.ts'
import { pruneBundles, pruneBundlesCooperatively } from './prune.ts'
import { prepareRestore } from './restore.ts'
import { assertSourceOutsideDirectory, openOwnedSource, resolveSqliteSource } from './source.ts'
import type { BackupConfig, BackupConfigInput, LucidDatabaseConfig } from './types.ts'

type ConfiguredArchive = { state: 'disabled' } | { state: 'enabled'; directory: string }

/**
 * Backup service bound in the container as `sqlite.backup`.
 *
 * @example
 * ```ts
 * import { defineConfig, SqliteBackup } from '@kevinjohn/adonisjs-sqlite-backup'
 *
 * const backup = new SqliteBackup(defineConfig({ directory: 'storage/backups' }), {
 *   connection: 'orchard',
 *   connections: {
 *     orchard: { client: 'better-sqlite3', connection: { filename: 'storage/orchard.sqlite' } },
 *   },
 * })
 * backup.checkSource()
 * backup.prepareDirectory()
 * const bundle = await backup.create()
 * ```
 */
export class SqliteBackup {
  readonly #config: BackupConfig
  readonly #database: LucidDatabaseConfig | undefined
  readonly #archive: ConfiguredArchive

  constructor(config: BackupConfigInput, database: LucidDatabaseConfig | undefined) {
    this.#config = defineConfig(config)
    this.#database = database
    const { directory } = this.#config
    this.#archive = directory ? { state: 'enabled', directory } : { state: 'disabled' }
  }

  /**
   * Resolved configuration, including a snapshot of the trusted keys.
   *
   * @example
   * ```ts
   * const { directory, keep } = backup.config
   * ```
   */
  get config(): BackupConfig {
    return this.#config
  }

  #requireBackupDirectory(override?: string): string {
    if (override !== undefined) {
      if (!override) throw new E_BACKUP_DISABLED()
      return override
    }
    if (this.#archive.state === 'disabled') throw new E_BACKUP_DISABLED()
    return this.#archive.directory
  }

  /**
   * Live SQLite path, read from Lucid’s connection config on every call.
   *
   * @example
   * ```ts
   * const livePath = backup.livePath()
   * ```
   */
  livePath(): string {
    this.#requireBackupDirectory()
    return resolveSqliteSource(this.#database, this.config.connection)
  }

  /**
   * Fail startup if the configured source cannot be opened, without creating a bundle.
   *
   * @example
   * ```ts
   * backup.checkSource()
   * ```
   */
  checkSource(): void {
    const path = this.livePath()
    try {
      const source = openOwnedSource(path)
      try {
        source.pragma('schema_version')
      } finally {
        source.close()
      }
    } catch (cause) {
      if (cause instanceof E_BACKUP_SOURCE) throw cause
      throw new E_BACKUP_SOURCE(`live database ${path} cannot be read`, {
        cause,
      })
    }
  }

  /**
   * Prepare the root after checking it does not contain the configured live database.
   *
   * @example
   * ```ts
   * backup.prepareDirectory()
   * ```
   */
  prepareDirectory(): void {
    const directory = resolveFilesystemPath(this.#requireBackupDirectory())
    this.#rejectLiveDatabaseInside(directory)
    prepareDirectory(directory)
  }

  /**
   * Copy the live database and publish a verified backup bundle.
   *
   * @example
   * ```ts
   * const bundle = await backup.create()
   * ```
   * @throws AggregateError propagated from bundle creation.
   */
  create(options: { now?: () => number; database?: NativeDatabase } = {}) {
    const directory = this.#requireBackupDirectory()
    const connection = this.config.connection ?? this.#database?.connection
    return createBundle({
      ...(options.database
        ? { source: { database: options.database } }
        : { livePath: this.livePath() }),
      directory,
      migrationsTable: connection
        ? this.#database?.connections[connection]?.migrations?.tableName
        : undefined,
      lockTimeoutMs: this.config.lockTimeoutMs,
      requireWal: this.config.requireWal,
      authenticity: this.config.authenticity,
      now: options.now,
    })
  }

  /**
   * List published bundles in creation order, oldest first.
   *
   * @example
   * ```ts
   * const bundles = backup.list()
   * ```
   */
  list(directory?: string) {
    return listBundles(this.#requireBackupDirectory(directory))
  }

  /**
   * Verify a published bundle, defaulting to the newest.
   *
   * @example
   * ```ts
   * const bundle = backup.verify()
   * ```
   */
  verify(name?: string, directory?: string) {
    return verifyBundle(this.#requireBackupDirectory(directory), name, this.config.authenticity)
  }

  /**
   * Stage a verified copy for recovery at an unused path.
   *
   * @example
   * ```ts
   * const staged = backup.prepareRestore({ target: 'storage/recovered.sqlite' })
   * ```
   * @throws AggregateError propagated from restore preparation.
   */
  prepareRestore(input: { target: string; name?: string; directory?: string }) {
    return prepareRestore({
      ...input,
      directory: this.#requireBackupDirectory(input.directory),
      livePath: resolveSqliteSource(this.#database, this.config.connection),
      authenticity: this.config.authenticity,
    })
  }

  #rejectLiveDatabaseInside(directory: string): void {
    let livePath: string | undefined
    try {
      livePath = resolveSqliteSource(this.#database, this.config.connection)
    } catch (error) {
      // A service can create backups from borrowed handles without a configured file source.
      if (!(error instanceof InvalidArgumentsException)) throw error
    }
    if (livePath !== undefined) assertSourceOutsideDirectory(livePath, directory)
  }

  /**
   * Remove unfinished bundles and keep the newest verified bundles.
   * Invalid READY bundles stay in place and are reported in `failed`. Unexpected verification
   * errors stop pruning before any bundles are removed.
   * `directory` prunes that archive instead of the configured root, for example the
   * `db:upgrade` pre-migration directory; it works while backups are disabled. A directory that
   * contains the live database is refused.
   *
   * The configured `lockTimeoutMs` is SQLite's busy timeout here: a holder outside this event
   * loop, such as another process, blocks this thread for up to that long, and a holder on this
   * event loop makes prune fail at once with `E_BACKUP_LOCKED`. `pruneCooperatively` waits for
   * either holder without blocking the event loop.
   *
   * With `authenticity`, unsigned bundles and bundles signed with a previous key stay in `failed`
   * on every run and make Ace `db:backup prune` exit 1. Move them to a separate private archive,
   * as described on `ArchiveAuthenticity`; prune never deletes a bundle that fails verification.
   *
   * @example
   * ```ts
   * const result = backup.prune({ keep: 7 })
   * ```
   * @throws AggregateError propagated from bundle pruning.
   */
  prune(options: { keep?: number; directory?: string } = {}) {
    return pruneBundles(this.#pruneInput(options))
  }

  /**
   * Remove unfinished bundles and keep the newest verified bundles, yielding between verifications.
   * Call this method to opt into yielding. Each individual bundle check and the removal pass
   * run synchronously. The archive lock is held through verification and removal.
   * Invalid READY bundles stay in place. Unexpected verification errors reject before removal.
   * The configured timeout covers waiting for a holder in this process or another process.
   * `directory` selects another archive as for `prune()`.
   *
   * @example
   * ```ts
   * const result = await backup.pruneCooperatively({ keep: 7 })
   * ```
   * @throws AggregateError propagated from bundle pruning.
   */
  async pruneCooperatively(options: { keep?: number; directory?: string } = {}) {
    return pruneBundlesCooperatively(this.#pruneInput(options))
  }

  #pruneInput(options: { keep?: number; directory?: string }) {
    const directory = resolveFilesystemPath(this.#requireBackupDirectory(options.directory))
    this.#rejectLiveDatabaseInside(directory)
    return {
      directory,
      keep: options.keep ?? this.config.keep,
      lockTimeoutMs: this.config.lockTimeoutMs,
      authenticity: this.config.authenticity,
    }
  }
}
