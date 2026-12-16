import { BaseCommand, flags } from '@adonisjs/core/ace'
import { InvalidArgumentsException } from '@adonisjs/core/exceptions'
import type { CommandOptions } from '@adonisjs/core/types/ace'
import type { Database } from '@adonisjs/lucid/database'
import type {} from '@adonisjs/lucid/database_provider'
import { MigrationRunner } from '@adonisjs/lucid/migration'
import { createBundle } from '../src/bundles.ts'
import { defineConfig } from '../src/define_config.ts'
import { prepareDirectory } from '../src/directory.ts'
import { BackupErrorDetails } from '../src/errors.ts'
import { logRecordedFailureDetails } from '../src/failure_output.ts'
import { resolveFilesystemPath } from '../src/paths.ts'
import { assertSafeLayout, normalizeConfiguredSqliteFilename } from '../src/source.ts'
import type { BackupConfigInput } from '../src/types.ts'
import { preMigrationBackupDirectory } from '../src/upgrade.ts'

/**
 * `node ace db:upgrade`: a verified pre-migration backup bundle, then the pending migrations. The
 * copy is skipped when the migrations table exists and Lucid lists migrations, none pending, so each
 * upgrade with pending migrations keeps one bundle; nothing removes those bundles automatically.
 * A failure is reported as one `Upgrade failed:` line, followed by any backup cleanup diagnostics
 * recorded on it; `error` and the exit code are left for a calling command.
 */
export default class DbUpgrade extends BaseCommand {
  static commandName = 'db:upgrade'
  static description = 'Back up the SQLite database, then run pending migrations'
  static options: CommandOptions = { startApp: true }

  @flags.boolean({
    description:
      'Generate schema classes with schema:generate after a successful migration, never in production',
    default: true,
    showNegatedVariantInHelp: true,
  })
  declare schemaGenerate: boolean

  #childReportedFailure = false

  /**
   * @throws AggregateError propagated by pre-migration bundle creation.
   */
  async run() {
    this.#childReportedFailure = false
    const db = await this.app.container.make('lucid.db')
    const connectionConfig = db.getRawConnection(db.primaryConnectionName)?.config
    if (connectionConfig?.client !== 'better-sqlite3') {
      throw new InvalidArgumentsException('db:upgrade requires the configured SQLite connection')
    }
    const filename = (connectionConfig.connection as { filename?: unknown } | undefined)?.filename
    const dbPath =
      typeof filename === 'string'
        ? normalizeConfiguredSqliteFilename(filename, connectionConfig.client)
        : ''
    const existing = await db.from('sqlite_master').where({ type: 'table' }).select('name').first()
    // An empty or in-memory database has nothing to roll back to.
    if (dbPath !== ':memory:' && existing) {
      await this.#backUpBeforeMigrating(db, dbPath, connectionConfig.migrations?.tableName)
    }
    // Lucid's migration runner, not `migration:run`: a nested command renders its own failure
    // with the stack, and only that command's `completed()` could stop it.
    const migrator = new MigrationRunner(db, this.app, { direction: 'up' })
    migrator.on('migration:completed', (file) => this.logger.log(`❯ migrated ${file.file.name}`))
    migrator.on('migration:error', (file) => this.logger.log(`❯ error ${file.file.name}`))
    await migrator.run()
    if (migrator.error) {
      this.error = migrator.error
      this.exitCode = 1
      return
    }
    if (migrator.status === 'skipped') this.logger.log('Already up to date')
    // Generated only after every migration succeeds.
    if (this.schemaGenerate && !this.app.inProduction) {
      const generate = await this.kernel.exec('schema:generate', [
        `--connection=${db.primaryConnectionName}`,
      ])
      if (generate.exitCode !== 0) {
        this.error = generate.error
        this.exitCode = generate.exitCode ?? 1
        this.#childReportedFailure = true
      }
    }
  }

  /**
   * Writes the pre-migration bundle, unless the migrations table exists and Lucid lists
   * migrations, none pending. The source, the backup config and the layout are checked either way.
   *
   * @throws AggregateError propagated by pre-migration bundle creation.
   */
  async #backUpBeforeMigrating(db: Database, dbPath: string, migrationsTable: string | undefined) {
    if (!dbPath || /^file:/i.test(dbPath)) {
      throw new InvalidArgumentsException('db:upgrade requires a file-backed SQLite connection')
    }
    // Validated as the service does, so a config written without `defineConfig` is refused too.
    const configured = this.app.config.get<BackupConfigInput | undefined>('backup', undefined)
    const config = configured === undefined ? undefined : defineConfig(configured)
    const directory = preMigrationBackupDirectory(dbPath, config?.directory)
    assertSafeLayout(resolveFilesystemPath(dbPath), resolveFilesystemPath(directory))
    // Lucid's `getList()` creates a missing migrations table, so it is asked only when the table
    // already exists; otherwise the copy is taken first, without that table.
    const journaled = await db
      .connection(db.primaryConnectionName)
      .schema.hasTable(migrationsTable ?? 'adonis_schema')
    // A journal Lucid cannot list, such as one without a column it reads, is backed up as before.
    const listed = journaled
      ? await new MigrationRunner(db, this.app, { direction: 'up' })
          .getList()
          .catch(() => undefined)
      : undefined
    // An empty list may still change the schema: with an empty journal Lucid loads a schema dump.
    if (listed?.length && !listed.some((migration) => migration.status === 'pending')) {
      this.logger.log('No pending migrations; pre-upgrade backup skipped')
      return
    }
    prepareDirectory(directory)
    // Use the journal table for the connection being migrated and the application's backup policy.
    const bundle = await createBundle({
      livePath: dbPath,
      directory,
      migrationsTable,
      lockTimeoutMs: config?.lockTimeoutMs,
      requireWal: config?.requireWal,
      authenticity: config?.authenticity,
    })
    for (const warning of bundle.warnings) this.logger.warning(warning)
    this.logger.success(`Pre-upgrade backup written ${bundle.path}`)
  }

  /**
   * Reports a failure kept in `error` without the stack: one headline, naming the recorded primary
   * failure of a compound backup failure, then the diagnostics `db:backup` prints for it.
   */
  async completed() {
    if (this.#childReportedFailure) return true
    if (!this.error) return false
    const details = BackupErrorDetails.get(this.error)
    const failure = details?.primaryFailure ? details.primaryFailure.error : this.error
    const detail =
      failure instanceof InvalidArgumentsException ? `Error: ${failure.message}` : String(failure)
    this.logger.error(`Upgrade failed: ${detail}`)
    logRecordedFailureDetails(this.logger, details)
    return true
  }
}
