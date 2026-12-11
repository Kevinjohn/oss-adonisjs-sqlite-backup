/**
 * Public exports available from the package root.
 *
 * @module sqlite-backup
 */
export * as errors from './src/errors.ts'

export { configure } from './configure.ts'
export { stubsRoot } from './stubs/main.ts'
export { defineConfig } from './src/define_config.ts'
export { SqliteBackup } from './src/sqlite_backup.ts'
export { BACKUP_ERROR_CODES } from './src/errors.ts'
export { BackupArchive } from './src/backup_archive.ts'
export { OperatorDatabase } from './src/operator.ts'
export type * from './src/types.ts'
