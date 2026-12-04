import { RuntimeException } from '@adonisjs/core/exceptions'
import type { ApplicationService } from '@adonisjs/core/types'
import { SqliteBackupFakes } from '../backup_fakes.ts'
import type { SqliteBackupFake, SqliteBackupFakeManager, SqliteBackupOverrides } from '../types.ts'

export type { SqliteBackupFake, SqliteBackupFakeManager, SqliteBackupOverrides }

/**
 * Override methods on the application's `sqlite.backup` service for the duration of a test.
 * Returns a disposable scope; use `using` or call `restore()` to remove the overrides.
 *
 * @example
 * ```ts
 * import { fakeSqliteBackup } from '@kevinjohn/adonisjs-sqlite-backup/testing'
 * import backup from '@kevinjohn/adonisjs-sqlite-backup/services/main'
 *
 * using fake = await fakeSqliteBackup(app, {
 *   list: () => [],
 * })
 *
 * backup.list()
 * ```
 */
export async function fakeSqliteBackup(
  app: ApplicationService,
  overrides: SqliteBackupOverrides
): Promise<SqliteBackupFake> {
  const fakes = await resolveFakes(app)
  return fakes.install(overrides)
}

/**
 * Resolve the application's `sqlite.backup` test fakes, for example to remove a fake whose scope
 * a failed test lost before it could call `restore()`.
 *
 * @example
 * ```ts
 * import { sqliteBackupFakes } from '@kevinjohn/adonisjs-sqlite-backup/testing'
 *
 * group.each.teardown(async () => {
 *   const fakes = await sqliteBackupFakes(app)
 *   fakes.restore()
 * })
 * ```
 */
export function sqliteBackupFakes(app: ApplicationService): Promise<SqliteBackupFakeManager> {
  return resolveFakes(app)
}

async function resolveFakes(app: ApplicationService): Promise<SqliteBackupFakes> {
  if (!app.container.hasBinding(SqliteBackupFakes)) {
    throw new RuntimeException('Register the SQLite backup provider before installing a test fake')
  }
  return app.container.make(SqliteBackupFakes)
}
