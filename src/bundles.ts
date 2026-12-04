import { InvalidArgumentsException } from '@adonisjs/core/exceptions'
import { sign } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { resolveArchiveAuthenticity, assertManifestSignature } from './authenticity.ts'
import { BackupFailureDetailsStore } from './failure_details.ts'
import { assertDirectory } from './directory.ts'
import { assertMigrations, readMigrationRows } from './migrations.ts'
import { readDatabaseIntegrityProblem } from './checks.ts'
import { E_BACKUP_INVALID, E_BACKUP_NOT_FOUND, E_BACKUP_SOURCE, E_BACKUP_UNSAFE } from './errors.ts'
import { resolveFilesystemPath } from './paths.ts'
import { hashFileSha256, syncPath, writeDurable } from './fs.ts'
import { InternalHooks } from './internal_hooks.ts'
import { waitForArchiveLock } from './lock.ts'
import {
  DATABASE,
  MANIFEST,
  MANIFEST_SIGNATURE,
  READY,
  requireFormattedBundleName,
  isBundleName,
  requireBundleTimestamp,
} from './names.ts'
import { openDatabase, type NativeDatabase } from './native.ts'
import { assertSafeLayout, requireBorrowedSourcePath, openOwnedSource } from './source.ts'
import type {
  ArchiveAuthenticity,
  BundleLocation,
  BundleManifest,
  BundleSummary,
  CreateBundleOptions,
  CreateResult,
} from './types.ts'

/** A clock-step allowance: a newest bundle further ahead of the clock than this is refused. */
export const MAX_FUTURE_MS = 24 * 60 * 60 * 1000

/**
 * Every real directory (not a symlink) with a valid bundle name, READY or not, oldest first.
 * Entries that vanish while listing (a concurrent prune) are skipped.
 */
export function listBundleDirectoryNames(directory: string): string[] {
  assertDirectory(directory)
  const names = readdirSync(directory)
  InternalHooks.step?.('list:read', directory)
  return names
    .filter(
      (name) =>
        isBundleName(name) &&
        lstatSync(join(directory, name), { throwIfNoEntry: false })?.isDirectory() === true
    )
    .sort()
}

type Publication =
  { state: 'unpublished'; bundle: BundleLocation } | { state: 'published'; bundle: BundleLocation }

/** Observe the marker itself, including an invalid marker that verification must diagnose. */
function observePublication(bundle: BundleLocation): Publication {
  return lstatSync(join(bundle.path, READY), { throwIfNoEntry: false })
    ? { state: 'published', bundle }
    : { state: 'unpublished', bundle }
}

type PublicationRead<T> = { state: 'read'; value: T } | { state: 'pruned'; cause: unknown }

function readPublication<T>(publication: Publication, read: () => T): PublicationRead<T> {
  try {
    return { state: 'read', value: read() }
  } catch (cause) {
    if (publication.state === 'unpublished') throw cause
    let current: Publication
    try {
      current = observePublication(publication.bundle)
    } catch {
      // The diagnostic lookup could not establish that the publication was pruned.
      throw cause
    }
    if (current.state === 'unpublished') return { state: 'pruned', cause }
    throw cause
  }
}

/**
 * Read a selected bundle, distinguishing an unfinished bundle from one unpublished by prune.
 */
export function readSelectedPublication<T>(publication: Publication, read: () => T): T {
  const result = readPublication(publication, read)
  if (result.state === 'pruned') {
    throw new E_BACKUP_NOT_FOUND(`bundle ${publication.bundle.name} was pruned`, {
      cause: result.cause,
    })
  }
  return result.value
}

/** Published bundles only, oldest first. Name order is creation order. */
export function listBundles(folder: string): BundleSummary[] {
  const directory = resolveFilesystemPath(folder)
  return listBundleDirectoryNames(directory).flatMap((name) => {
    const bundle = { name, path: join(directory, name) }
    const publication = observePublication(bundle)
    if (publication.state === 'unpublished') return []
    const manifestPath = join(bundle.path, MANIFEST)
    const manifestObservation = existsSync(manifestPath) ? 'present' : 'missing'
    InternalHooks.step?.('list:ready', bundle.path)
    const result = readPublication(publication, () => {
      try {
        return { state: 'read', createdAt: readManifest(bundle).createdAt } as const
      } catch (error) {
        if (manifestObservation === 'present' && !existsSync(manifestPath)) {
          return { state: 'manifest_vanished' } as const
        }
        throw error
      }
    })
    return result.state === 'read' && result.value.state === 'read'
      ? [{ ...bundle, createdAt: result.value.createdAt }]
      : []
  })
}

/** Pick a bundle by name (a real directory, never a symlink), or the newest READY bundle. */
export function requireSelectedBundle(directory: string, name?: string): Publication {
  if (name !== undefined) {
    requireBundleTimestamp(name)
    const path = join(directory, name)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) throw new E_BACKUP_NOT_FOUND(`no bundle ${name}`)
    if (!stat.isDirectory()) {
      throw new E_BACKUP_UNSAFE(`${name} is not a bundle directory`)
    }
    const publication = observePublication({ name, path })
    if (publication.state === 'unpublished' && !lstatSync(path, { throwIfNoEntry: false })) {
      throw new E_BACKUP_NOT_FOUND(`bundle ${name} was pruned`)
    }
    return publication
  }
  for (const entry of listBundleDirectoryNames(directory).reverse()) {
    const publication = observePublication({ name: entry, path: join(directory, entry) })
    if (publication.state === 'published') return publication
  }
  throw new E_BACKUP_NOT_FOUND(`no READY bundle in ${directory}`)
}

function isMigrationManifest(value: unknown): value is NonNullable<BundleManifest['migrations']> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.table === 'string' &&
    record.table.length > 0 &&
    Number.isSafeInteger(record.count) &&
    Number(record.count) >= 0 &&
    (record.last === null || typeof record.last === 'string')
  )
}

/** Read the manifest of a published bundle; a missing READY means the bundle does not exist yet. */
export function readManifest(
  bundle: BundleLocation,
  authenticity?: ArchiveAuthenticity
): BundleManifest {
  try {
    if (!statSync(join(bundle.path, READY), { throwIfNoEntry: false })) {
      throw new E_BACKUP_INVALID(`bundle ${bundle.name} has no READY marker`)
    }
  } catch (cause) {
    if (cause instanceof E_BACKUP_INVALID) throw cause
    throw new E_BACKUP_INVALID(`bundle ${bundle.name} READY marker cannot be read`, { cause })
  }
  let bytes: Buffer
  let manifest: BundleManifest
  try {
    if (
      !lstatSync(join(bundle.path, READY)).isFile() ||
      !lstatSync(join(bundle.path, MANIFEST)).isFile()
    ) {
      throw new E_BACKUP_INVALID('expected regular READY and manifest files')
    }
    bytes = readFileSync(join(bundle.path, MANIFEST))
    manifest = JSON.parse(bytes.toString('utf8')) as BundleManifest
    if (
      manifest?.format !== 1 ||
      typeof manifest.sha256 !== 'string' ||
      typeof manifest.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(manifest.createdAt)) ||
      new Date(manifest.createdAt).toISOString() !== manifest.createdAt ||
      (Object.hasOwn(manifest, 'migrations') && !isMigrationManifest(manifest.migrations))
    )
      throw new E_BACKUP_INVALID('bad shape')
  } catch (cause) {
    throw new E_BACKUP_INVALID(`bundle ${bundle.name} manifest is unreadable`, {
      cause,
    })
  }
  if (authenticity !== undefined) {
    assertManifestSignature(bundle, bytes, authenticity.verificationKey)
    assertManifestNamesBundle(bundle, manifest)
  }
  return manifest
}

/**
 * A signed manifest must belong to its folder, or a signed bundle copied under a newer name would
 * count as the newest recovery point. A manifest written before `name` existed is accepted only
 * when its `createdAt` is the timestamp of its folder name.
 */
function assertManifestNamesBundle(bundle: BundleLocation, manifest: BundleManifest): void {
  if (manifest.name !== undefined) {
    if (manifest.name !== bundle.name) {
      throw new E_BACKUP_INVALID(`bundle ${bundle.name} manifest names ${manifest.name}`)
    }
    return
  }
  if (Date.parse(manifest.createdAt) !== requireBundleTimestamp(bundle.name)) {
    throw new E_BACKUP_INVALID(`bundle ${bundle.name} manifest is not bound to its name`)
  }
}

/** Check a database file against a manifest: size, sha256, full integrity and FK checks. */
export function assertMatchesManifest(
  path: string,
  manifest: BundleManifest,
  label: string,
  { propagateNativeError = false }: { propagateNativeError?: boolean } = {}
): void {
  let matches: boolean
  try {
    const stat = lstatSync(path)
    if (!stat.isFile()) throw new E_BACKUP_INVALID('expected a regular database file')
    matches = stat.size === manifest.bytes && hashFileSha256(path) === manifest.sha256
  } catch (cause) {
    throw new E_BACKUP_INVALID(`${label}: database file cannot be read`, {
      cause,
    })
  }
  if (!matches) {
    throw new E_BACKUP_INVALID(`${label}: checksum does not match manifest`)
  }
  const problem = readDatabaseIntegrityProblem(path)
  if (problem) {
    if (propagateNativeError && 'cause' in problem) throw problem.cause
    throw new E_BACKUP_INVALID(`${label}: ${problem.message}`)
  }
  if (manifest.migrations) assertMigrations(path, manifest.migrations)
}

function assertBundleContents(
  bundle: BundleLocation,
  authenticity?: ArchiveAuthenticity,
  options?: { propagateNativeError?: boolean }
): void {
  const manifest = readManifest(bundle, authenticity)
  assertMatchesManifest(join(bundle.path, DATABASE), manifest, `bundle ${bundle.name}`, options)
}

/**
 * Check a READY bundle under the caller's archive lock. Return a failure for damaged content.
 * Operational errors propagate so the caller can stop before deleting any recovery points.
 */
export function checkBundleForRetention(
  bundle: BundleLocation,
  authenticity?: ArchiveAuthenticity
): string | undefined {
  try {
    assertBundleContents(bundle, authenticity, { propagateNativeError: true })
  } catch (error) {
    let cause = error
    while (cause instanceof E_BACKUP_INVALID && cause.cause !== undefined) {
      cause = cause.cause
    }
    const code = (cause as NodeJS.ErrnoException | undefined)?.code ?? ''
    if (
      cause instanceof E_BACKUP_INVALID ||
      cause instanceof SyntaxError ||
      code === 'ENOENT' ||
      code === 'SQLITE_NOTADB' ||
      /^SQLITE_CORRUPT(?:_|$)/.test(code)
    ) {
      return error instanceof Error ? error.message : String(error)
    }
    throw cause
  }
}

/**
 * Re-verify a published bundle in place. Lock-free: if prune unpublishes the bundle while it is
 * being checked, the result is E_BACKUP_NOT_FOUND, not a false E_BACKUP_INVALID.
 */
export function verifyBundle(
  folder: string,
  name?: string,
  authenticity?: ArchiveAuthenticity
): BundleLocation {
  const directory = resolveFilesystemPath(folder)
  const publication = requireSelectedBundle(directory, name)
  const { bundle } = publication
  InternalHooks.step?.('verify:listed', bundle.path)
  InternalHooks.step?.('verify:selected', bundle.path)
  return readSelectedPublication(publication, () => {
    assertBundleContents(bundle, authenticity)
    return bundle
  })
}

type BundleChronology =
  | { state: 'first' }
  | { state: 'following'; newestStamp: number }
  | { state: 'clock_refused'; newest: string }

function readBundleChronology(directory: string, clock: number): BundleChronology {
  const newest = listBundleDirectoryNames(directory).at(-1)
  if (!newest) return { state: 'first' }
  const newestStamp = requireBundleTimestamp(newest)
  return newestStamp > clock + MAX_FUTURE_MS
    ? { state: 'clock_refused', newest }
    : { state: 'following', newestStamp }
}

function nextBundleName(directory: string, clock: number): string {
  const chronology = readBundleChronology(directory, clock)
  switch (chronology.state) {
    case 'clock_refused':
      throw new E_BACKUP_UNSAFE(
        `newest bundle ${chronology.newest} is dated more than 24 h after the clock; fix the clock or move it`
      )
    case 'following':
      return requireFormattedBundleName(Math.max(clock, chronology.newestStamp + 1))
    case 'first':
      return requireFormattedBundleName(clock)
  }
}

type BundleCreation =
  | { phase: 'unowned' }
  | { phase: 'owned'; path: string }
  | { phase: 'published'; result: CreateResult }
  | { phase: 'failed'; path?: string; error: unknown }

type BundleCleanupFailure = { kind: 'resource' | 'bundle'; error: unknown }

/**
 * Close a copy handle and retain its close failure if work on the handle already failed.
 * @throws AggregateError propagated from work on the handle or from closing it.
 */
function withCopyHandle(
  handle: NativeDatabase,
  work: (handle: NativeDatabase) => void,
  cleanupFailures: BundleCleanupFailure[]
): void {
  let workFailure: { error: unknown } | undefined
  try {
    work(handle)
  } catch (error) {
    workFailure = { error }
  }
  try {
    handle.close()
  } catch (error) {
    if (!workFailure) throw error
    cleanupFailures.push({ kind: 'resource', error })
  }
  if (workFailure) throw workFailure.error
}

function removeFailedBundle(bundlePath: string): void {
  const marker = join(bundlePath, READY)
  if (existsSync(marker)) {
    unlinkSync(marker)
    syncPath(bundlePath)
  }
  InternalHooks.step?.('create:cleanup', bundlePath)
  rmSync(bundlePath, { recursive: true, force: true })
}

/**
 * Online copy -> full checks -> manifest -> READY last, all under the directory lock.
 * A bundle without READY is not a backup; prune removes it once nobody holds the lock.
 * @throws AggregateError propagated from creation or resource cleanup, or created when multiple
 * failures are observed.
 */
export async function createBundle(
  input: CreateBundleOptions & { directory: string; authenticity?: ArchiveAuthenticity }
): Promise<CreateResult> {
  const { lockTimeoutMs = 0, requireWal = false, now = Date.now, authenticity } = input
  const capability = resolveArchiveAuthenticity(authenticity)
  if (capability.mode === 'verify_only') {
    throw new InvalidArgumentsException(
      'backup authenticity requires a signing key to create a bundle'
    )
  }
  const signingKey = capability.mode === 'sign_and_verify' ? capability.signingKey : undefined
  const borrowed = input.source?.database
  const hasBorrowed = borrowed !== undefined
  const hasLivePath = input.livePath !== undefined
  if (hasBorrowed === hasLivePath) {
    throw new InvalidArgumentsException(
      'createBundle requires exactly one of livePath or source.database'
    )
  }
  const livePath = hasBorrowed
    ? requireBorrowedSourcePath(borrowed)
    : resolveFilesystemPath(input.livePath!)
  const directory = resolveFilesystemPath(input.directory)
  assertDirectory(directory, { requirePrivateRoot: true })
  assertSafeLayout(livePath, directory)
  const lock = await waitForArchiveLock(directory, lockTimeoutMs)
  const warnings: string[] = []
  let source: NativeDatabase | undefined
  let creation: BundleCreation = { phase: 'unowned' }
  const cleanupFailures: BundleCleanupFailure[] = []
  try {
    let journalMode: string
    try {
      source = borrowed ?? openOwnedSource(livePath)
      journalMode = String(source.pragma('journal_mode', { simple: true }))
    } catch (cause) {
      if (cause instanceof E_BACKUP_SOURCE || cause instanceof AggregateError) throw cause
      throw new E_BACKUP_SOURCE(`live database ${livePath} cannot be read`, {
        cause,
      })
    }
    // The backup API cannot run from a connection with an open transaction.
    if (source.inTransaction) {
      throw new E_BACKUP_SOURCE(
        'the borrowed database handle has an open transaction; commit or roll it back first'
      )
    }
    if (journalMode !== 'wal') {
      const message = `live database uses journal_mode=${journalMode}, not WAL: writers in other processes wait for the whole copy`
      if (requireWal) throw new E_BACKUP_SOURCE(message)
      warnings.push(message)
    }
    // Names must stay strictly increasing even if the clock steps back, because prune orders by
    // name. A newest bundle far in the future is a stray or a wrong clock: refuse, do not follow it.
    const clock = now()
    const name = nextBundleName(directory, clock)
    const bundlePath = join(directory, name)
    InternalHooks.step?.('create:naming', directory)
    try {
      mkdirSync(bundlePath, { mode: 0o700 })
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause
      throw new E_BACKUP_UNSAFE(`${bundlePath} already exists`, {
        cause,
      })
    }
    creation = { phase: 'owned', path: bundlePath }
    syncPath(directory)
    const file = join(bundlePath, DATABASE)
    const migrationsTable = input.migrationsTable ?? 'adonis_schema'
    const migrations = readMigrationRows(source, migrationsTable)
    InternalHooks.step?.('create:copying', file)
    // One step: the default 100-page steps restart on every write by another connection and
    // never finish under sustained writes. One step copies under a single SQLite read snapshot.
    await source.backup(file, { progress: () => 0x7fffffff })
    InternalHooks.step?.('create:copied', file)
    withCopyHandle(
      openDatabase(file, { fileMustExist: true }),
      (copy) => {
        copy.pragma('wal_checkpoint(TRUNCATE)')
        copy.pragma('journal_mode = DELETE')
      },
      cleanupFailures
    )
    rmSync(`${file}-wal`, { force: true })
    rmSync(`${file}-shm`, { force: true })
    withCopyHandle(
      openDatabase(file, { fileMustExist: true, readonly: true }),
      (journal) => {
        if (!isDeepStrictEqual(readMigrationRows(journal, migrationsTable), migrations)) {
          throw new E_BACKUP_INVALID(`new backup migration journal ${migrationsTable} mismatch`)
        }
      },
      cleanupFailures
    )
    const problem = readDatabaseIntegrityProblem(file)
    if (problem) throw new E_BACKUP_INVALID(`new backup failed: ${problem.message}`)
    chmodSync(file, 0o400)
    syncPath(file)
    InternalHooks.step?.('create:checked', file)
    const manifest: BundleManifest = {
      format: 1,
      name,
      createdAt: new Date(clock).toISOString(),
      bytes: statSync(file).size,
      sha256: hashFileSha256(file),
      sourceJournalMode: journalMode,
      ...(migrations
        ? {
            migrations: {
              table: migrationsTable,
              count: migrations.length,
              last: (migrations.at(-1)?.name as string | undefined) ?? null,
            },
          }
        : {}),
    }
    if (manifest.migrations && !isMigrationManifest(manifest.migrations)) {
      throw new E_BACKUP_INVALID('new backup has unsupported migration metadata')
    }
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2))
    writeDurable(join(bundlePath, MANIFEST), manifestBytes)
    if (signingKey) {
      writeDurable(join(bundlePath, MANIFEST_SIGNATURE), sign(null, manifestBytes, signingKey))
    }
    syncPath(bundlePath)
    InternalHooks.step?.('create:manifest', file)
    writeDurable(join(bundlePath, READY), '')
    syncPath(bundlePath)
    syncPath(directory)
    creation = {
      phase: 'published',
      result: { name, path: bundlePath, createdAt: manifest.createdAt, manifest, warnings },
    }
  } catch (error) {
    creation = {
      phase: 'failed',
      path: creation.phase === 'owned' ? creation.path : undefined,
      error,
    }
  }

  try {
    if (!borrowed) source?.close()
  } catch (error) {
    cleanupFailures.push({ kind: 'resource', error })
  }
  const bundlePath = creation.phase === 'failed' ? creation.path : creation.result.path
  if (bundlePath && (creation.phase === 'failed' || cleanupFailures.length)) {
    try {
      removeFailedBundle(bundlePath)
    } catch (error) {
      cleanupFailures.push({ kind: 'bundle', error })
    }
  }
  // Release can relinquish the transaction and then fail to close, so bundle cleanup ends here.
  try {
    lock.release()
  } catch (error) {
    cleanupFailures.push({ kind: 'resource', error })
  }

  if (cleanupFailures.length === 0) {
    if (creation.phase === 'published') return creation.result
    throw creation.error
  }
  if (creation.phase === 'published' && cleanupFailures.length === 1) throw cleanupFailures[0].error

  const bundleCleanupFailure = cleanupFailures.find(({ kind }) => kind === 'bundle')
  const resourceCleanupErrors = cleanupFailures
    .filter(({ kind }) => kind === 'resource')
    .map(({ error }) => error)
  const errors = cleanupFailures.map(({ error }) => error)
  const primary = creation.phase === 'failed' ? creation.error : errors.shift()
  let message = 'bundle cleanup failed'
  if (creation.phase === 'failed' && resourceCleanupErrors.length) {
    message = 'bundle creation and cleanup failed'
  } else if (resourceCleanupErrors.length > 1) {
    message = 'native resource cleanup failed'
  }
  throw BackupFailureDetailsStore.combine([primary, ...errors], message, {
    ...(bundleCleanupFailure ? { cleanupError: bundleCleanupFailure.error } : {}),
    ...(resourceCleanupErrors.length &&
    (creation.phase === 'failed' || resourceCleanupErrors.length > 1)
      ? { resourceCleanupErrors }
      : {}),
  })
}
