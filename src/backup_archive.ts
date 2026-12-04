import { InvalidArgumentsException } from '@adonisjs/core/exceptions'
import { resolveArchiveAuthenticity } from './authenticity.ts'
import { createBundle, listBundles, verifyBundle } from './bundles.ts'
import { prepareDirectory } from './directory.ts'
import { acquireLock } from './lock.ts'
import { pruneBundles, pruneBundlesCooperatively } from './prune.ts'
import { prepareRestore } from './restore.ts'
import type { ArchiveAuthenticity, CreateBundleOptions } from './types.ts'

/**
 * Standalone operations for a directory of SQLite backup bundles.
 *
 * @example
 * ```ts
 * import { BackupArchive } from '@kevinjohn/adonisjs-sqlite-backup'
 *
 * const archive = new BackupArchive('storage/backups')
 * archive.prepareDirectory()
 * const bundle = await archive.create({ livePath: 'storage/orchard.sqlite' })
 * ```
 */
export class BackupArchive {
  #authenticity: ArchiveAuthenticity | undefined

  /**
   * Set the archive directory and optionally require Ed25519 signatures.
   * An empty `directory` is refused, because it is the disabled `backup.directory` setting;
   * pass `'.'` to use the current directory.
   *
   * @example
   * ```ts
   * const archive = new BackupArchive('storage/imported-backups', {
   *   authenticity: { verificationKey },
   * })
   * archive.verify()
   * ```
   */
  constructor(
    readonly directory: string,
    { authenticity }: { authenticity?: ArchiveAuthenticity } = {}
  ) {
    if (directory === '') {
      throw new InvalidArgumentsException('backup archive directory must not be empty')
    }
    const capability = resolveArchiveAuthenticity(authenticity)
    this.#authenticity = capability.mode === 'unsigned' ? undefined : capability
  }

  /**
   * Create the archive directory or tighten its permissions to 0700.
   *
   * @example
   * ```ts
   * archive.prepareDirectory()
   * ```
   */
  prepareDirectory(): void {
    prepareDirectory(this.directory)
  }

  /**
   * Copy a file-backed source or a borrowed native handle and publish a verified bundle.
   * If creation and source cleanup succeed, a lock release failure rejects the call and leaves
   * the bundle available for verification.
   *
   * @example
   * ```ts
   * const bundle = await archive.create({ livePath: 'storage/orchard.sqlite' })
   * ```
   * @throws AggregateError propagated from bundle creation.
   */
  create(options: CreateBundleOptions) {
    return createBundle({ ...options, directory: this.directory, authenticity: this.#authenticity })
  }

  /**
   * List published bundles oldest first.
   *
   * @example
   * ```ts
   * const bundles = archive.list()
   * ```
   */
  list() {
    return listBundles(this.directory)
  }

  /**
   * Verify a published bundle, defaulting to the newest.
   *
   * @example
   * ```ts
   * const bundle = archive.verify()
   * ```
   */
  verify(name?: string) {
    return verifyBundle(this.directory, name, this.#authenticity)
  }

  /**
   * Stage a verified copy at an unused target, keeping the live database in place.
   *
   * @example
   * ```ts
   * const staged = archive.prepareRestore({
   *   livePath: 'storage/orchard.sqlite',
   *   target: 'storage/recovered.sqlite',
   * })
   * ```
   * @throws AggregateError propagated from restore preparation.
   */
  prepareRestore(options: { target: string; livePath: string; name?: string }) {
    return prepareRestore({
      ...options,
      directory: this.directory,
      authenticity: this.#authenticity,
    })
  }

  /**
   * Remove unfinished bundles and keep the newest verified bundles.
   * Invalid READY bundles stay in place and are reported in `failed`. Unexpected verification
   * errors stop pruning before any bundles are removed.
   * The caller must choose an archive that does not contain a live database.
   * A holder on the same event loop makes prune fail immediately with `E_BACKUP_LOCKED`.
   * The timeout applies to other holders.
   *
   * @example
   * ```ts
   * const result = archive.prune({ keep: 7 })
   * ```
   * @throws AggregateError propagated from bundle pruning.
   */
  prune(options: { keep: number; lockTimeoutMs?: number }) {
    return pruneBundles({ ...options, directory: this.directory, authenticity: this.#authenticity })
  }

  /**
   * Remove unfinished bundles and keep the newest verified bundles, yielding between verifications.
   * Call this method to opt into yielding. Each individual bundle check and the removal pass
   * run synchronously. The archive lock is held through verification and removal.
   * Invalid READY bundles stay in place. Unexpected verification errors reject before removal.
   * The caller must choose an archive that does not contain a live database. The timeout covers
   * waiting for a holder in this process or another process, and defaults to no waiting.
   *
   * @example
   * ```ts
   * const result = await archive.pruneCooperatively({ keep: 7 })
   * ```
   * @throws AggregateError propagated from bundle pruning.
   */
  pruneCooperatively(options: { keep: number; lockTimeoutMs?: number }) {
    return pruneBundlesCooperatively({
      ...options,
      directory: this.directory,
      authenticity: this.#authenticity,
    })
  }

  /**
   * Acquire the archive lock. The caller must provide an existing private local directory and
   * keep the returned lock referenced until release.
   * A holder on the same event loop causes an immediate `E_BACKUP_LOCKED` error, even with
   * a positive timeout.
   * If `release()` throws after rollback and close both fail, the lock can still be held; call
   * `release()` again.
   *
   * @example
   * ```ts
   * const lock = archive.acquireLock(250)
   * try {
   *   await performArchiveMaintenance()
   * } finally {
   *   lock.release()
   * }
   * ```
   * @throws AggregateError propagated from lock acquisition.
   */
  acquireLock(timeoutMs = 0) {
    return acquireLock(this.directory, timeoutMs)
  }
}
