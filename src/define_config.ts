import { InvalidArgumentsException } from '@adonisjs/core/exceptions'
import { resolveArchiveAuthenticity } from './authenticity.ts'
import type { BackupConfig, BackupConfigInput } from './types.ts'
import { assertLockTimeout } from './lock.ts'

/**
 * Validate `config/backup.ts` and return a frozen copy with defaults.
 *
 * @example
 * ```ts
 * import { defineConfig } from '@kevinjohn/adonisjs-sqlite-backup'
 *
 * export default defineConfig({ directory: 'storage/backups', keep: 14, requireWal: true })
 * ```
 */
export function defineConfig(input: BackupConfigInput): BackupConfig {
  if (
    input.connection !== undefined &&
    (typeof input.connection !== 'string' || !input.connection.trim())
  ) {
    throw new InvalidArgumentsException('backup connection must be a non-empty string')
  }
  if (input.directory !== undefined && typeof input.directory !== 'string') {
    throw new InvalidArgumentsException('backup directory must be a string')
  }
  if (input.requireWal !== undefined && typeof input.requireWal !== 'boolean') {
    throw new InvalidArgumentsException('backup requireWal must be a boolean')
  }
  const keep = input.keep ?? 7
  if (!Number.isInteger(keep) || keep < 1) {
    throw new InvalidArgumentsException(`backup keep must be an integer >= 1 (got ${keep})`)
  }
  const lockTimeoutMs = input.lockTimeoutMs ?? 0
  assertLockTimeout(lockTimeoutMs)
  const capability = resolveArchiveAuthenticity(input.authenticity)
  const authenticity =
    capability.mode === 'unsigned'
      ? {}
      : {
          authenticity: Object.freeze({
            verificationKey: capability.verificationKey,
            ...(capability.mode === 'sign_and_verify' ? { signingKey: capability.signingKey } : {}),
          }),
        }
  return Object.freeze({
    connection: input.connection,
    directory: input.directory ?? '',
    keep,
    lockTimeoutMs,
    requireWal: input.requireWal ?? false,
    ...authenticity,
  })
}
