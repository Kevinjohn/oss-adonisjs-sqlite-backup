import { lstatSync, rmSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { assertDirectory } from './directory.ts'
import { checkBundleForRetention, listBundleDirectoryNames } from './bundles.ts'
import { InvalidArgumentsException, RuntimeException } from '@adonisjs/core/exceptions'
import { resolveFilesystemPath } from './paths.ts'
import { syncPath } from './fs.ts'
import { InternalHooks } from './internal_hooks.ts'
import { acquireLock } from './lock.ts'
import { READY } from './names.ts'
import type { ArchiveAuthenticity, PruneProgress, PruneResult } from './types.ts'

function attachProgress(error: unknown, progress: PruneProgress): Error {
  const failure =
    error instanceof Error && Object.isExtensible(error)
      ? error
      : new RuntimeException(String(error), { cause: error })
  return Object.defineProperty(failure, 'pruneProgress', { value: progress })
}

export function pruneKeepProblem(keep: number): string | undefined {
  if (!Number.isInteger(keep) || keep < 1) {
    return `keep must be an integer >= 1 (got ${keep})`
  }
}

/**
 * Verify READY bundles before retaining the newest `keep` verified bundles and removing older
 * verified bundles. Invalid READY bundles stay in place and are reported as per-item failures.
 * Unfinished bundles (no READY) are removed too: create holds the lock for its whole run, so an
 * unfinished bundle seen under the lock belongs to a create that crashed. Only directories
 * matching the bundle name pattern are touched. Unexpected verification errors abort before removal.
 * If finalization fails, the thrown error carries the observed `pruneProgress`.
 *
 * @example
 * ```ts
 * const result = pruneBundles({ directory: 'storage/backups', keep: 7 })
 * ```
 * @throws AggregateError propagated from lock acquisition or release, or created if pruning
 * throws a non-Error value and releasing the lock also fails.
 */
export function pruneBundles(input: {
  directory: string
  keep: number
  lockTimeoutMs?: number
  authenticity?: ArchiveAuthenticity
}): PruneResult {
  const { keep: retainedBundleCount, lockTimeoutMs = 0 } = input
  const directory = resolveFilesystemPath(input.directory)
  const keepProblem = pruneKeepProblem(retainedBundleCount)
  if (keepProblem) throw new InvalidArgumentsException(keepProblem)
  const result: PruneResult = { removed: [], abandoned: [], failed: [] }
  assertDirectory(directory, { requirePrivateRoot: true })
  const lock = acquireLock(directory, lockTimeoutMs)
  let syncingArchive = false
  try {
    const verified: string[] = []
    const unfinished: string[] = []
    for (const name of listBundleDirectoryNames(directory)) {
      const path = join(directory, name)
      const marker = lstatSync(join(path, READY), { throwIfNoEntry: false })
      if (!marker) {
        unfinished.push(name)
        continue
      }
      const problem = marker.isFile()
        ? checkBundleForRetention({ name, path }, input.authenticity)
        : 'expected a regular READY file'
      if (problem !== undefined) {
        result.failed.push({ name, reason: `verification failed: ${problem}` })
        continue
      }
      verified.push(name)
    }
    const remove = (name: string, into: string[]) => {
      const path = join(directory, name)
      try {
        // Unpublish first so a crash mid-removal leaves an unfinished bundle, never a broken READY one.
        if (lstatSync(join(path, READY), { throwIfNoEntry: false })) {
          unlinkSync(join(path, READY))
          syncPath(path)
        }
        InternalHooks.step?.('prune:unpublished', name)
        rmSync(path, { recursive: true, force: true })
        into.push(name)
      } catch (error) {
        result.failed.push({ name, reason: String(error) })
      }
    }
    for (const name of verified.slice(0, Math.max(0, verified.length - retainedBundleCount)))
      remove(name, result.removed)
    for (const name of unfinished) remove(name, result.abandoned)
    if (result.removed.length + result.abandoned.length > 0) {
      syncingArchive = true
      syncPath(directory)
    }
  } catch (cause) {
    const error = syncingArchive
      ? attachProgress(cause, { ...result, archiveSyncFailed: true })
      : cause
    try {
      lock.release()
    } catch (cleanupError) {
      if (error instanceof Error) {
        Object.defineProperty(error, 'resourceCleanupErrors', { value: [cleanupError] })
      } else {
        const combined = new AggregateError([error, cleanupError], 'prune and cleanup failed')
        Object.defineProperty(combined, 'resourceCleanupErrors', { value: [cleanupError] })
        throw combined
      }
    }
    throw error
  }
  try {
    lock.release()
  } catch (error) {
    throw attachProgress(error, { ...result, archiveSyncFailed: false })
  }
  return result
}
