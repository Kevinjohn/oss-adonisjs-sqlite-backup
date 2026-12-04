import { BackupFailureDetailsStore } from './failure_details.ts'
import type { BackupFailureDetails } from './types.ts'

/**
 * Details from the backup operation that threw an error.
 *
 * @example
 * ```ts
 * import { errors } from '@kevinjohn/adonisjs-sqlite-backup'
 *
 * const details = errors.BackupErrorDetails.get(error)
 * ```
 */
export class BackupErrorDetails {
  /**
   * Read immutable diagnostic collections while preserving the original error. If pruning
   * records progress on the same error object again, this method returns the latest snapshot.
   *
   * @example
   * ```ts
   * import { errors } from '@kevinjohn/adonisjs-sqlite-backup'
   *
   * try {
   *   archive.prune({ keep: 7 })
   * } catch (error) {
   *   const progress = errors.BackupErrorDetails.get(error)?.pruneProgress
   *   reportRemovals(progress?.removed ?? [])
   *   throw error
   * }
   * ```
   */
  static get(error: unknown): BackupFailureDetails | undefined {
    return BackupFailureDetailsStore.get(error)
  }
}
