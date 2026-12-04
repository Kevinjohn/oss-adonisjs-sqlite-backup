import { lstatSync, rmSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { isNativeError } from 'node:util/types'
import { assertDirectory } from './directory.ts'
import { checkBundleForRetention, listBundleDirectoryNames } from './bundles.ts'
import { InvalidArgumentsException } from '@adonisjs/core/exceptions'
import { resolveFilesystemPath } from './paths.ts'
import { E_BACKUP_PRUNE_FAILURE } from './errors.ts'
import { syncPath } from './fs.ts'
import { BackupFailureDetailsStore } from './failure_details.ts'
import { InternalHooks } from './internal_hooks.ts'
import { acquireLock, waitForArchiveLock } from './lock.ts'
import { READY } from './names.ts'
import type { ArchiveAuthenticity, DirectoryLock, PruneProgress, PruneResult } from './types.ts'

type PruneMutation = { phase: 'unchanged' } | { phase: 'needs_sync' }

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

function withPruneProgress(error: unknown, progress: PruneProgress): Error {
  const failure = isNativeError(error) ? error : new E_BACKUP_PRUNE_FAILURE({ cause: error })
  return BackupFailureDetailsStore.withPruneProgress(failure, progress)
}

export function pruneKeepProblem(keep: number): string | undefined {
  if (!Number.isInteger(keep) || keep < 1) {
    return `keep must be an integer >= 1 (got ${keep})`
  }
}

interface PruneInput {
  directory: string
  keep: number
  lockTimeoutMs?: number
  authenticity?: ArchiveAuthenticity
}

/**
 * Prune unfinished bundles and all but the newest `keep` verified bundles.
 *
 * @throws AggregateError propagated from lock acquisition or pruning.
 */
export function pruneBundles(input: PruneInput): PruneResult {
  const request = resolvePruneInput(input)
  const lock = acquireLock(request.directory, request.lockTimeoutMs)
  const pruning = pruneLockedArchive(request, lock)
  let step = pruning.next()
  while (!step.done) step = pruning.next()
  return step.value
}

/**
 * Prune unfinished and excess verified bundles, yielding before each full verification.
 *
 * @throws AggregateError propagated from lock acquisition or pruning.
 */
export async function pruneBundlesCooperatively(input: PruneInput): Promise<PruneResult> {
  const request = resolvePruneInput(input)
  const lock = await waitForArchiveLock(request.directory, request.lockTimeoutMs)
  const pruning = pruneLockedArchive(request, lock)
  let step = pruning.next()
  while (!step.done) {
    await setImmediate()
    step = pruning.next()
  }
  return step.value
}

function resolvePruneInput(input: PruneInput): PruneInput {
  const directory = resolveFilesystemPath(input.directory)
  const keepProblem = pruneKeepProblem(input.keep)
  if (keepProblem) throw new InvalidArgumentsException(keepProblem)
  assertDirectory(directory, { requirePrivateRoot: true })
  return { ...input, directory }
}

/**
 * Classify every candidate before removing anything, and release the lock after cleanup.
 *
 * @throws AggregateError propagated from verification, removal or lock release, or created
 * when more than one of those operations fails.
 */
function* pruneLockedArchive(
  { directory, keep, authenticity }: PruneInput,
  lock: DirectoryLock
): Generator<void, PruneResult> {
  const result: PruneResult = { removed: [], abandoned: [], failed: [] }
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
      if (!marker.isFile()) {
        result.failed.push({ name, reason: 'verification failed: expected a regular READY file' })
        continue
      }
      yield
      const problem = checkBundleForRetention({ name, path }, authenticity)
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
    for (const name of verified.slice(0, Math.max(0, verified.length - keep)))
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
    else throw withPruneProgress(error, { ...result, archiveSyncFailed })
  }
  if (!failure) return result

  const error = cleanupErrors.length
    ? BackupFailureDetailsStore.combine(
        [failure.error, ...cleanupErrors],
        'prune and cleanup failed',
        {
          resourceCleanupErrors: cleanupErrors,
        }
      )
    : failure.error
  throw archive.mutation.phase === 'needs_sync'
    ? withPruneProgress(error, { ...result, archiveSyncFailed })
    : error
}
