import { RuntimeException } from '@adonisjs/core/exceptions'
import { SqliteBackupFakeScope, type SqliteBackupFake } from './backup_fake_scope.ts'
import type { SqliteBackup } from './sqlite_backup.ts'

/**
 * Partial override map applied to the bound `sqlite.backup` service during a test.
 * An undefined value delegates to the original service.
 */
export type SqliteBackupOverrides = Partial<SqliteBackup>

type FakeState = { state: 'original' } | { state: 'overridden'; overrides: SqliteBackupOverrides }

/**
 * Per-application fake registry that wraps the `sqlite.backup` singleton in a proxy so
 * `services/main` and `app.container.make('sqlite.backup')` share active test overrides.
 */
export class SqliteBackupFakes {
  #state: FakeState = { state: 'original' }

  wrap(service: SqliteBackup): SqliteBackup {
    return new Proxy(service, {
      get: (target, key) => {
        const state = this.#state
        if (state.state === 'overridden' && Object.hasOwn(state.overrides, key)) {
          const override = state.overrides[key as keyof SqliteBackupOverrides]
          if (override !== undefined) return override
        }
        const value = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }

  install(overrides: SqliteBackupOverrides): SqliteBackupFake {
    if (this.#state.state === 'overridden') {
      throw new RuntimeException(
        'SQLite backup already has an active test fake for this application'
      )
    }

    this.#state = { state: 'overridden', overrides: { ...overrides } }
    return new SqliteBackupFakeScope(() => {
      this.#state = { state: 'original' }
    })
  }
}
