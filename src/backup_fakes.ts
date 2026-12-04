import { RuntimeException } from '@adonisjs/core/exceptions'
import { SqliteBackupFakeScope } from './backup_fake_scope.ts'
import type { SqliteBackup } from './sqlite_backup.ts'
import type { SqliteBackupFake, SqliteBackupFakeManager, SqliteBackupOverrides } from './types.ts'

type FakeState = { state: 'original' } | { state: 'overridden'; overrides: SqliteBackupOverrides }

/**
 * Per-application fake registry that wraps the `sqlite.backup` singleton in a proxy so
 * `services/main` and `app.container.make('sqlite.backup')` share active test overrides.
 */
export class SqliteBackupFakes implements SqliteBackupFakeManager {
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

    const installed: FakeState = { state: 'overridden', overrides: { ...overrides } }
    this.#state = installed
    return new SqliteBackupFakeScope(() => {
      if (this.#state === installed) this.restore()
    })
  }

  restore(): void {
    this.#state = { state: 'original' }
  }
}
