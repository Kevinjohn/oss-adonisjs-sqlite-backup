import { RuntimeException } from '@adonisjs/core/exceptions'
import type { PruneProgress } from './types.ts'

type CleanupDetails = {
  readonly cleanupError?: unknown
  readonly resourceCleanupErrors?: readonly unknown[]
}

/** Diagnostics observed while finishing a failed backup operation. */
export type BackupFailureDetails = CleanupDetails & {
  readonly pruneProgress?: PruneProgress
}

export class BackupFailureRegistry {
  static readonly #details = new WeakMap<Error, BackupFailureDetails>()

  static get(error: unknown): BackupFailureDetails | undefined {
    return error instanceof Error ? this.#details.get(error) : undefined
  }

  /** Construct an aggregate without editing the primary or any incoming aggregate. */
  static combine(
    failures: readonly [unknown, ...unknown[]],
    description: string,
    details: CleanupDetails
  ): AggregateError {
    const [primary] = failures
    const message =
      primary instanceof Error && !(primary instanceof AggregateError)
        ? primary.message
        : description
    const error = Object.assign(new AggregateError(failures, message, { cause: primary }), details)
    this.#details.set(error, details)
    return error
  }

  static withPruneProgress(error: unknown, pruneProgress: PruneProgress): Error {
    const failure =
      error instanceof Error ? error : new RuntimeException(String(error), { cause: error })
    this.#details.set(failure, { ...this.get(failure), pruneProgress })
    return failure
  }
}
