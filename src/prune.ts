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

type PruneMutation = { phase: 'unchanged' } | { phase: 'needs_sync' }

function attachProgress(error: unknown, progress: PruneProgress): Error {
  const failure =
    error instanceof Error && Object.isExtensible(error) && !Object.hasOwn(error, 'pruneProgress')
      ? error
      : new RuntimeException(String(error), { cause: error })
  return Object.defineProperty(failure, 'pruneProgress', { value: progress })
}

/** A local permission refusal leaves a bundle for the operator to repair. Other I/O errors abort. */
function removeBundleEntry(work: () => void, name: string, result: PruneResult): boolean {
  try {
    work()
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code
    if (code !== 'EACCES' && code !== 'EPERM') throw error
    result.failed.push({ name, reason: String(error) })
    return false
  }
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
 * Unexpected removal errors abort further deletion. If removal or finalization fails, the
 * thrown error carries the observed `pruneProgress` when deletion was attempted.
 *
 * @example
 * ```ts
 * const result = pruneBundles({ directory: 'storage/backups', keep: 7 })
 * ```
 * @throws AggregateError propagated from lock acquisition or release, or created when multiple
 * failures are observed and the original failure is an aggregate or cannot carry cleanup diagnostics.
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
  const archive: { mutation: PruneMutation } = { mutation: { phase: 'unchanged' } }
  let failure: { error: unknown } | undefined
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
      const marker = join(path, READY)
      // Unpublish first so a crash mid-removal leaves an unfinished bundle.
      if (lstatSync(marker, { throwIfNoEntry: false })) {
        if (!removeBundleEntry(() => unlinkSync(marker), name, result)) return
        archive.mutation = { phase: 'needs_sync' }
        syncPath(path)
      }
      const removed = removeBundleEntry(
        () => {
          InternalHooks.step?.('prune:unpublished', name)
          // Recursive removal can change directory contents before reporting failure.
          archive.mutation = { phase: 'needs_sync' }
          rmSync(path, { recursive: true, force: true })
        },
        name,
        result
      )
      if (!removed) return
      into.push(name)
    }
    for (const name of verified.slice(0, Math.max(0, verified.length - retainedBundleCount)))
      remove(name, result.removed)
    for (const name of unfinished) remove(name, result.abandoned)
  } catch (error) {
    failure = { error }
  }
  let archiveSyncFailed = false
  const cleanupErrors: unknown[] = []
  if (archive.mutation.phase === 'needs_sync') {
    try {
      syncPath(directory)
    } catch (error) {
      archiveSyncFailed = true
      if (failure) cleanupErrors.push(error)
      else failure = { error }
    }
  }
  try {
    lock.release()
  } catch (error) {
    if (failure) cleanupErrors.push(error)
    else throw attachProgress(error, { ...result, archiveSyncFailed })
  }
  if (!failure) return result

  let { error } = failure
  if (cleanupErrors.length) {
    if (
      !(error instanceof Error) ||
      error instanceof AggregateError ||
      !Object.isExtensible(error) ||
      Object.hasOwn(error, 'resourceCleanupErrors')
    ) {
      error = new AggregateError([error, ...cleanupErrors], 'prune and cleanup failed', {
        cause: error,
      })
    }
    Object.defineProperty(error, 'resourceCleanupErrors', { value: cleanupErrors })
  }
  throw archive.mutation.phase === 'needs_sync'
    ? attachProgress(error, { ...result, archiveSyncFailed })
    : error
}
