import { RuntimeException } from '@adonisjs/core/exceptions'
import { SqliteBackupFakeScope, type SqliteBackupFake } from './backup_fake_scope.ts'
import type { SqliteBackup } from './sqlite_backup.ts'

/**
 * Partial override map applied to the bound `sqlite.backup` service during a test.
 */
export type SqliteBackupOverrides = Partial<SqliteBackup>

/**
 * Per-application fake registry that wraps the `sqlite.backup` singleton in a proxy so
 * `services/main` and `app.container.make('sqlite.backup')` share active test overrides.
 */
export class SqliteBackupFakes {
  #overrides: SqliteBackupOverrides | null = null

  wrap(service: SqliteBackup): SqliteBackup {
    return new Proxy(service, {
      get: (target, key) => {
        if (this.#overrides && Object.hasOwn(this.#overrides, key)) {
          return this.#overrides[key as keyof SqliteBackupOverrides]
        }
        const value = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }

  install(overrides: SqliteBackupOverrides): SqliteBackupFake {
    if (this.#overrides !== null) {
      throw new RuntimeException(
        'SQLite backup already has an active test fake for this application'
      )
    }

    this.#overrides = { ...overrides }
    return new SqliteBackupFakeScope(() => {
      this.#overrides = null
    })
  }
}
