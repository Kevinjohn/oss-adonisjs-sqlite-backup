import { isNativeError } from 'node:util/types'
import { BackupErrorDetails } from './backup_error_details.ts'
import type { BackupFailureDetails, PruneResult } from './types.ts'

/** The Ace logger levels the failure output uses. */
export interface FailureLogger {
  warning(message: string): void
  error(message: string): void
}

/** Read a native error's own message without invoking accessors; other values are stringified. */
export function readFailureMessage(error: unknown): string | undefined {
  if (isNativeError(error)) {
    const value = Object.getOwnPropertyDescriptor(error, 'message')?.value
    return typeof value === 'string' ? value : undefined
  }
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) {
    return String(error)
  }
}

/** One-line description of a thrown value, prefixed with `Error:` or `AggregateError:`. */
export function describeFailure(error: unknown): string {
  const message = readFailureMessage(error) ?? 'failure details unavailable'
  if (!isNativeError(error)) return message
  if (error instanceof AggregateError) return `AggregateError: ${message}`
  return `Error: ${message}`
}

/**
 * Log each bundle prune left in place, with its reason: a bundle that failed verification was kept
 * for inspection and never a removal candidate; any other entry is a removal that failed.
 */
export function logPruneFailures(
  logger: FailureLogger,
  failures: readonly Readonly<PruneResult['failed'][number]>[]
): void {
  for (const failure of failures) {
    const label = failure.reason.startsWith('verification failed:')
      ? 'kept invalid bundle'
      : 'could not remove'
    logger.warning(`${label} ${failure.name}: ${failure.reason}`)
  }
}

/**
 * Log the diagnostics recorded for a failed backup operation after its headline: prune progress,
 * temporary-file cleanup and native cleanup failures. Logs nothing when none were recorded.
 */
export function logRecordedFailureDetails(
  logger: FailureLogger,
  details: BackupFailureDetails | undefined
): void {
  const progress = details?.pruneProgress
  if (progress) {
    logPruneFailures(logger, progress.failed)
    for (const name of progress.removed) logger.warning(`Observed removed bundle: ${name}`)
    for (const name of progress.abandoned)
      logger.warning(`Observed removed unfinished bundle: ${name}`)
    if (progress.archiveSyncFailed) {
      logger.warning('Archive sync failed. Removal durability is unconfirmed.')
    }
  }
  if (details && Object.hasOwn(details, 'cleanupError')) {
    logger.error(`backup temp cleanup failed: ${describeFailure(details.cleanupError)}`)
  }
  for (const resourceError of details?.resourceCleanupErrors ?? []) {
    const nestedDetails = BackupErrorDetails.get(resourceError)
    const diagnostic = nestedDetails?.primaryFailure
      ? nestedDetails.primaryFailure.error
      : resourceError
    logger.error(`backup native cleanup failed: ${describeFailure(diagnostic)}`)
    for (const nestedError of nestedDetails?.resourceCleanupErrors ?? []) {
      logger.error(`backup native cleanup failed: ${describeFailure(nestedError)}`)
    }
  }
}
