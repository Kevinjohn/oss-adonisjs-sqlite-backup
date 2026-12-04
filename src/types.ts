import type { KeyObject } from 'node:crypto'

/** The native driver operations this package uses. */
export interface NativeDatabase {
  exec(sql: string): unknown
  prepare(sql: string): {
    get(...params: unknown[]): unknown
    run(...params: unknown[]): unknown
    all(...params: unknown[]): unknown[]
    safeIntegers(enabled?: boolean): { all(...params: unknown[]): unknown[] }
  }
  pragma(sql: string, options?: { simple?: boolean }): unknown
  backup(path: string, options?: { progress?: (info: unknown) => number }): Promise<unknown>
  close(): void
  readonly inTransaction: boolean
}

/** The stable code for each expected backup failure. */
export type BackupErrorCode =
  | 'E_BACKUP_LOCKED'
  | 'E_BACKUP_OPERATOR_CLEANUP'
  | 'E_BACKUP_PRUNE_FAILURE'
  | 'E_BACKUP_SOURCE'
  | 'E_BACKUP_INVALID'
  | 'E_BACKUP_WRITE'
  | 'E_BACKUP_UNSAFE'
  | 'E_BACKUP_NOT_FOUND'
  | 'E_BACKUP_DISABLED'

export interface DirectoryLock {
  /**
   * Release the directory lock after the protected operation finishes.
   *
   * When `ROLLBACK` fails and leaves the transaction open, and closing the handle also fails,
   * this throws and the lock stays held: call `release()` again. A lock that `create` or `prune`
   * dropped after such a failure is freed when its handle is garbage-collected or the process
   * exits; until then the directory stays locked and acquisition fails with `E_BACKUP_LOCKED`.
   *
   * @example
   * ```ts
   * lock.release()
   * ```
   * @throws AggregateError propagated from rollback or close, or created when both fail.
   */
  release(): void
}

/**
 * Trusted Ed25519 keys supplied by the host. A public key alone enables verification and
 * refuses bundle creation.
 *
 * Retention trusts this one `verificationKey`. After authenticity is enabled or the key is
 * rotated, unsigned bundles and bundles signed with the previous key fail verification: prune
 * leaves them in place, reports them in `failed` on every run and never counts them toward
 * `keep`, and Ace `db:backup prune` exits 1 until they are moved to a separate private archive.
 * `new BackupArchive(dir, { authenticity: { verificationKey: previousKey } })` verifies,
 * restores and prunes the bundles signed with that previous key; open the archive without
 * `authenticity` for trusted unsigned copies. A verification failure never makes a bundle
 * eligible for deletion.
 *
 * @example
 * ```ts
 * import { createPublicKey } from 'node:crypto'
 * import { readFileSync } from 'node:fs'
 * import type { ArchiveAuthenticity } from '@kevinjohn/adonisjs-sqlite-backup'
 *
 * const authenticity: ArchiveAuthenticity = {
 *   verificationKey: createPublicKey(readFileSync('/etc/backup/trusted-public.pem')),
 * }
 * ```
 */
export interface ArchiveAuthenticity {
  readonly verificationKey: KeyObject
  readonly signingKey?: KeyObject
}

/** Options accepted by `defineConfig` in `config/backup.ts`. */
export interface BackupConfigInput {
  /** Lucid connection to back up. Defaults to the primary connection (`database.connection`). */
  connection?: string
  /** Directory holding the bundles. Must not contain the live database. */
  directory?: string
  /** READY bundles kept by `prune` (the `--keep` flag overrides it). Default 7. */
  keep?: number
  /**
   * Directory-lock wait before `E_BACKUP_LOCKED`: integer milliseconds 0–2,147,483,647. Default 0.
   * Create, `db:upgrade` and `pruneCooperatively` poll for any holder without blocking the event
   * loop. Synchronous `prune` and Ace `db:backup prune` block the thread while a holder outside
   * this event loop, such as another process, keeps the lock, and fail at once with
   * `E_BACKUP_LOCKED` when an operation on this event loop holds it.
   */
  lockTimeoutMs?: number
  /** Refuse non-WAL sources instead of warning. Default false. */
  requireWal?: boolean
  /**
   * Sign new manifests and require authentication when checking bundles. Retention trusts one
   * key: see `ArchiveAuthenticity` for bundles that are unsigned or signed with a previous key.
   */
  authenticity?: ArchiveAuthenticity
}

/** Config after defaults are applied. */
export interface BackupConfig {
  readonly connection?: string
  readonly directory: string
  readonly keep: number
  readonly lockTimeoutMs: number
  readonly requireWal: boolean
  readonly authenticity?: ArchiveAuthenticity
}

/** The part of Lucid's `config/database.ts` the package reads. */
export interface LucidDatabaseConfig {
  connection: string
  connections: Record<
    string,
    { client: string; connection?: unknown; migrations?: { tableName?: string } }
  >
}

/** Content of `manifest.json` inside each bundle. */
export interface BundleManifest {
  format: 1
  createdAt: string
  bytes: number
  sha256: string
  sourceJournalMode: string
  migrations?: { table: string; count: number; last: string | null }
}

/** A published (READY) bundle. */
export interface BundleLocation {
  name: string
  path: string
}

/** A READY bundle with its manifest creation time. */
export interface BundleSummary extends BundleLocation {
  createdAt: string
}

/** Standalone copy options for a path or a borrowed native SQLite handle. */
export type CreateBundleOptions = (
  { livePath: string; source?: never } | { source: { database: NativeDatabase }; livePath?: never }
) & {
  migrationsTable?: string
  lockTimeoutMs?: number
  requireWal?: boolean
  now?: () => number
}

/** Result of `create`. */
export interface CreateResult extends BundleSummary {
  manifest: BundleManifest
  warnings: string[]
}

/**
 * Result of `prune`.
 *
 * @example
 * ```ts
 * const result: PruneResult = archive.prune({ keep: 7 })
 * ```
 */
export interface PruneResult {
  /** Verified bundles removed beyond `keep`, oldest first. */
  removed: string[]
  /** Unfinished bundles (no READY) removed; only possible while holding the lock. */
  abandoned: string[]
  /** Invalid READY bundles left in place and bundles whose removal failed, with reasons. */
  failed: Array<{ name: string; reason: string }>
}

/** Observations available as `errors.BackupErrorDetails.get(error)?.pruneProgress`. */
export interface PruneProgress {
  readonly removed: readonly string[]
  readonly abandoned: readonly string[]
  readonly failed: readonly Readonly<PruneResult['failed'][number]>[]
  /** The final archive sync failed, so removal durability is unconfirmed. */
  readonly archiveSyncFailed: boolean
}

/** Diagnostics observed while finishing a failed backup operation. */
export interface BackupFailureDetails {
  /** The first thrown value in a package-created compound failure. */
  readonly primaryFailure?: { readonly error: unknown }
  readonly cleanupError?: unknown
  readonly resourceCleanupErrors?: readonly unknown[]
  readonly pruneProgress?: PruneProgress
}
