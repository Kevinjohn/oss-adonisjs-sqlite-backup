import { join } from 'node:path'
import { resolveFilesystemPath } from './paths.ts'

/**
 * Where the pre-migration backup bundle is written: `pre-migration` under the configured backup
 * directory, or `<database>.backups` beside the database when backups are not configured.
 * Either way the bundles stay outside the configured root's retention; `db:backup prune
 * --directory` bounds them.
 */
export function preMigrationBackupDirectory(dbPath: string, configuredDirectory?: string): string {
  return configuredDirectory
    ? join(resolveFilesystemPath(configuredDirectory), 'pre-migration')
    : `${resolveFilesystemPath(dbPath)}.backups`
}
