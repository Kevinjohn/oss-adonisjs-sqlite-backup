import { RuntimeException } from '@adonisjs/core/exceptions'
import type { ApplicationService } from '@adonisjs/core/types'
import type { SqliteBackupFake } from '../backup_fake_scope.ts'
import { SqliteBackupFakes, type SqliteBackupOverrides } from '../backup_fakes.ts'

export type { SqliteBackupFake, SqliteBackupOverrides }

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
  if (!app.container.hasBinding(SqliteBackupFakes)) {
    throw new RuntimeException('Register the SQLite backup provider before installing a test fake')
  }

  const fakes = await app.container.make(SqliteBackupFakes)
  return fakes.install(overrides)
}
