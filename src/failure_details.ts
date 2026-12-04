import type { BackupFailureDetails, PruneProgress } from './types.ts'

type CleanupDetails = Pick<BackupFailureDetails, 'cleanupError' | 'resourceCleanupErrors'>

export class BackupFailureDetailsStore {
  static readonly #details = new WeakMap<object, BackupFailureDetails>()

  static get(error: unknown): BackupFailureDetails | undefined {
    return error !== null && (typeof error === 'object' || typeof error === 'function')
      ? this.#details.get(error)
      : undefined
  }

  /** Construct an aggregate without editing or reading properties of the failures. */
  static combine(
    failures: readonly [unknown, ...unknown[]],
    description: string,
    details: CleanupDetails
  ): AggregateError {
    const [primary] = failures
    const error = new AggregateError(failures, description, { cause: primary })
    const { resourceCleanupErrors } = details
    this.#details.set(
      error,
      Object.freeze({
        ...details,
        primaryFailure: Object.freeze({ error: primary }),
        ...(resourceCleanupErrors
          ? { resourceCleanupErrors: Object.freeze([...resourceCleanupErrors]) }
          : {}),
      })
    )
    return error
  }

  static withPruneProgress(error: Error, progress: PruneProgress): Error {
    const pruneProgress = Object.freeze({
      removed: Object.freeze([...progress.removed]),
      abandoned: Object.freeze([...progress.abandoned]),
      failed: Object.freeze(progress.failed.map((item) => Object.freeze({ ...item }))),
      archiveSyncFailed: progress.archiveSyncFailed,
    })
    this.#details.set(error, Object.freeze({ ...this.get(error), pruneProgress }))
    return error
  }
}
