import { RuntimeException } from '@adonisjs/core/exceptions'
import type { ApplicationService } from '@adonisjs/core/types'
import { SqliteBackupFakes } from '../src/backup_fakes.ts'
import { SqliteBackup } from '../src/sqlite_backup.ts'
import type { BackupConfigInput, LucidDatabaseConfig } from '../src/types.ts'

declare module '@adonisjs/core/types' {
  interface ContainerBindings {
    'sqlite.backup': SqliteBackup
  }
}

/** Binds `sqlite.backup`, built from `config/backup.ts` and Lucid's `config/database.ts`. */
export default class SqliteBackupProvider {
  constructor(protected app: ApplicationService) {}

  /** Registers the backup service and its test override state as application singletons. */
  register() {
    this.app.container.singleton(SqliteBackupFakes, () => new SqliteBackupFakes())

    this.app.container.singleton('sqlite.backup', async () => {
      const config = this.app.config.get<BackupConfigInput | undefined>('backup', undefined)
      if (!config) {
        throw new RuntimeException(
          'config/backup.ts is missing: run "node ace configure @kevinjohn/adonisjs-sqlite-backup"'
        )
      }
      const fakes = await this.app.container.make(SqliteBackupFakes)
      return fakes.wrap(
        new SqliteBackup(config, this.app.config.get<LucidDatabaseConfig>('database'))
      )
    })
  }
}
