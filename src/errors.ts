import { Exception } from '@adonisjs/core/exceptions'
import type { BackupErrorCode } from './types.ts'

export { BackupErrorDetails } from './backup_error_details.ts'
export type { BackupErrorCode }

/** An archive lock or an exclusive live database lock is unavailable. */
export class BackupLockedException extends Exception {
  static code = 'E_BACKUP_LOCKED' as const
  static status = 500
  declare code: typeof BackupLockedException.code

  constructor(message: string, options?: ErrorOptions) {
    super(message, { cause: options?.cause })
  }
}

/** A SQLite source does not meet the operation's requirements. */
export class BackupSourceException extends Exception {
  static code = 'E_BACKUP_SOURCE' as const
  static status = 500
  declare code: typeof BackupSourceException.code

  constructor(message: string, options?: ErrorOptions) {
    super(message, { cause: options?.cause })
  }
}

/** A bundle or copy failed verification. */
export class BackupInvalidException extends Exception {
  static code = 'E_BACKUP_INVALID' as const
  static status = 500
  declare code: typeof BackupInvalidException.code

  constructor(message: string, options?: ErrorOptions) {
    super(message, { cause: options?.cause })
  }
}

/** A durable file write made no progress. */
export class BackupWriteException extends Exception {
  static code = 'E_BACKUP_WRITE' as const
  static status = 500
  declare code: typeof BackupWriteException.code

  constructor(message: string, options?: ErrorOptions) {
    super(message, { cause: options?.cause })
  }
}

/** The request failed a path, layout or operation safety check. */
export class BackupUnsafeException extends Exception {
  static code = 'E_BACKUP_UNSAFE' as const
  static status = 500
  declare code: typeof BackupUnsafeException.code

  constructor(message: string, options?: ErrorOptions) {
    super(message, { cause: options?.cause })
  }
}

/** No selected bundle or backup root was found. */
export class BackupNotFoundException extends Exception {
  static code = 'E_BACKUP_NOT_FOUND' as const
  static status = 500
  declare code: typeof BackupNotFoundException.code

  constructor(message: string, options?: ErrorOptions) {
    super(message, { cause: options?.cause })
  }
}

/** Configured backups are disabled. Supply an explicit directory for recovery. */
export class BackupDisabledException extends Exception {
  static code = 'E_BACKUP_DISABLED' as const
  static status = 500
  static message = 'backups are disabled'
  declare code: typeof BackupDisabledException.code

  constructor(options?: ErrorOptions) {
    super(undefined, { cause: options?.cause })
  }
}

/** Pruning failed with a non-Error value after recording progress. */
export class BackupPruneFailureException extends Exception {
  static code = 'E_BACKUP_PRUNE_FAILURE' as const
  static status = 500
  static message = 'pruning failed with a non-Error value'
  declare code: typeof BackupPruneFailureException.code

  constructor(options?: ErrorOptions) {
    super(undefined, { cause: options?.cause })
  }
}

/** One or more managed pools failed to complete operator teardown. */
export class BackupOperatorCleanupException extends Exception {
  static code = 'E_BACKUP_OPERATOR_CLEANUP' as const
  static status = 500
  declare code: typeof BackupOperatorCleanupException.code

  constructor(connection: string, roles: readonly string[], options?: ErrorOptions) {
    super(`Operator connection ${connection} pool cleanup incomplete: ${roles.join(', ')}`, {
      cause: options?.cause,
    })
  }
}

/** Pruning threw a non-Error value and recorded its progress. */
export const E_BACKUP_PRUNE_FAILURE = BackupPruneFailureException
/** Operator connection teardown did not finish. */
export const E_BACKUP_OPERATOR_CLEANUP = BackupOperatorCleanupException
/** An archive lock or an exclusive live database lock is unavailable. */
export const E_BACKUP_LOCKED = BackupLockedException
/** The SQLite source fails an operation requirement. */
export const E_BACKUP_SOURCE = BackupSourceException
/** A bundle or copy failed verification. */
export const E_BACKUP_INVALID = BackupInvalidException
/** A durable file write made no progress. */
export const E_BACKUP_WRITE = BackupWriteException
/** A path, layout or operation failed a safety check. */
export const E_BACKUP_UNSAFE = BackupUnsafeException
/** The selected bundle or backup root could not be found. */
export const E_BACKUP_NOT_FOUND = BackupNotFoundException
/** Backup operations are disabled by application configuration. */
export const E_BACKUP_DISABLED = BackupDisabledException

/** The stable codes for the package's backup exceptions. */
export const BACKUP_ERROR_CODES = [
  E_BACKUP_LOCKED.code,
  E_BACKUP_OPERATOR_CLEANUP.code,
  E_BACKUP_PRUNE_FAILURE.code,
  E_BACKUP_SOURCE.code,
  E_BACKUP_INVALID.code,
  E_BACKUP_WRITE.code,
  E_BACKUP_UNSAFE.code,
  E_BACKUP_NOT_FOUND.code,
  E_BACKUP_DISABLED.code,
] as const satisfies readonly BackupErrorCode[]
