import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/** A peer set the consumer installs: the declared floors or the newest versions in range. */
export type ConsumerProfile = 'floor' | 'latest'

/** What `pnpm test:consumer` was asked to check. */
export interface ConsumerOptions {
  profiles: ConsumerProfile[]
  /** An existing archive to check instead of building and packing the checkout. */
  archive?: string
}

export const consumerUsage =
  'Usage: pnpm test:consumer [--profile=floor|latest|all] [--package=<archive.tgz or https URL>]'

/** Thrown for arguments `pnpm test:consumer` does not accept. */
export class ConsumerUsageError extends Error {}

/** Parse the command line, refusing unknown, malformed and repeated options. */
export function parseConsumerOptions(args: string[]): ConsumerOptions {
  const values = new Map<string, string>()
  for (const arg of args) {
    const match = /^--(profile|package)=(.+)$/.exec(arg)
    if (!match) throw new ConsumerUsageError(`Unexpected argument: ${arg}`)
    if (values.has(match[1])) throw new ConsumerUsageError(`Repeated option: --${match[1]}`)
    values.set(match[1], match[2])
  }
  const profile = values.get('profile') ?? 'all'
  if (profile !== 'all' && profile !== 'floor' && profile !== 'latest')
    throw new ConsumerUsageError(`Unknown profile: ${profile}`)
  return {
    profiles: profile === 'all' ? ['floor', 'latest'] : [profile],
    archive: values.get('package'),
  }
}

type Version = [number, number, number]

const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

function parseStableVersion(value: string): Version | undefined {
  const match = stableVersion.exec(value)
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined
}

function compareVersions(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

/** Each `^x.y.z` alternative of a peer range. Other range forms are refused, not guessed. */
function parseCaretRange(name: string, range: string): Version[] {
  return range.split('||').map((alternative) => {
    const caret = /^\^(.*)$/.exec(alternative.trim())
    const base = caret ? parseStableVersion(caret[1]) : undefined
    if (!base) throw new Error(`${name}: only ^x.y.z peer ranges are supported, found "${range}"`)
    return base
  })
}

function satisfiesCaret(version: Version, base: Version): boolean {
  if (compareVersions(version, base) < 0) return false
  if (base[0] > 0) return version[0] === base[0]
  if (base[1] > 0) return version[0] === 0 && version[1] === base[1]
  return compareVersions(version, base) === 0
}

/** The oldest version a peer range accepts: the floor a consumer may pin. */
export function resolvePeerFloor(name: string, range: string): string {
  const [floor] = parseCaretRange(name, range).sort(compareVersions)
  return floor.join('.')
}

/** The greatest stable published version inside a peer range, ignoring dist-tags. */
export function resolveLatestVersion(name: string, range: string, published: unknown): string {
  if (!Array.isArray(published)) throw new Error(`${name}: the registry returned no version list`)
  const bases = parseCaretRange(name, range)
  const candidates = published
    .filter((value): value is string => typeof value === 'string')
    .map(parseStableVersion)
    .filter((version): version is Version => version !== undefined)
    .filter((version) => bases.some((base) => satisfiesCaret(version, base)))
    .sort(compareVersions)
  const latest = candidates.at(-1)
  if (!latest) throw new Error(`${name}: the registry lists no stable version for "${range}"`)
  return latest.join('.')
}

const defaultTimeoutMs = 10 * 60_000
let activeChild: ChildProcess | undefined

function killGroup(child: ChildProcess): void {
  try {
    if (child.pid) process.kill(-child.pid, 'SIGKILL')
  } catch (error) {
    // The group has already exited.
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

/** Kill the running command's whole process group, for the interrupt handler. */
export function killActiveCommand(): void {
  if (activeChild) killGroup(activeChild)
}

export interface RunCommandOptions {
  env: NodeJS.ProcessEnv
  timeoutMs?: number
  /** Exit codes that count as success; the default is 0 only. */
  exitCodes?: number[]
}

/**
 * Run a command in its own process group and return its stdout. Throws with both streams when
 * it fails or outlives the timeout, even if the group leader had already exited successfully.
 */
export function runCommand(
  cwd: string,
  command: string[],
  { env, timeoutMs = defaultTimeoutMs, exitCodes = [0] }: RunCommandOptions
): Promise<string> {
  console.log(`[consumer] ${command.join(' ')}`)
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command[0], command.slice(1), {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    activeChild = child
    let stdout = ''
    let stderr = ''
    let timedOut = false
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    const timer = setTimeout(() => {
      timedOut = true
      killGroup(child)
    }, timeoutMs)
    const fail = (reason: string) =>
      reject(new Error(`${command.join(' ')} ${reason}\n${(stdout + stderr).slice(-8000)}`))
    child.once('error', (error) => {
      clearTimeout(timer)
      fail(`could not start: ${error.message}`)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (activeChild === child) activeChild = undefined
      if (timedOut) fail(`timed out after ${timeoutMs}ms`)
      else if (code !== null && exitCodes.includes(code)) resolvePromise(stdout)
      else fail(`failed (${code ?? signal})`)
    })
  })
}

/**
 * The first candidate with no `node_modules` in it or any ancestor. Node walks ancestor
 * `node_modules` directories, so a consumer below one would resolve packages it never installed.
 */
export function resolveTemporaryParent(candidates: string[]): string {
  const parent = candidates.find((candidate) => {
    for (let directory = resolve(candidate); ; directory = dirname(directory)) {
      if (existsSync(join(directory, 'node_modules'))) return false
      if (dirname(directory) === directory) return true
    }
  })
  if (!parent)
    throw new Error(
      `Every temporary directory has node_modules above it (${candidates.join(', ')}); set TMPDIR elsewhere`
    )
  return parent
}

/** The compiler diagnostics reported inside one installed package's own files. */
export function listPackageDiagnostics(output: string, packageName: string): string[] {
  // tsc prints paths relative to the consumer, so the package may start the line.
  const escaped = packageName.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  const insidePackage = new RegExp(
    `(^|/)node_modules/${escaped}/[^(]*\\(\\d+,\\d+\\): error TS\\d+:`
  )
  return output.split('\n').filter((line) => insidePackage.test(line))
}

function isRunning(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function readLockOwner(lock: string): number | undefined {
  try {
    return Number(readFileSync(lock, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * Take the lock file for this process. The lock appears with its owner's PID already written, so
 * a lock whose owner is gone is stale: it is renamed aside, which only one claimant can do, and a
 * live lock moved aside by a lost race is put back.
 */
export function acquireLock(lock: string): void {
  // A dead run's PID can be reused by an unrelated process, so say when deleting is safe.
  const busy = (owner: number | undefined) =>
    new Error(
      `Another consumer run (PID ${owner}) is building this checkout; wait for it, or delete ${lock} if PID ${owner} is not a consumer run`
    )
  const candidate = `${lock}.${process.pid}.${randomUUID()}`
  writeFileSync(candidate, String(process.pid))
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        linkSync(candidate, lock)
        return
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      const owner = readLockOwner(lock)
      if (owner === undefined) continue
      if (isRunning(owner)) throw busy(owner)
      const stale = `${lock}.stale.${randomUUID()}`
      try {
        renameSync(lock, stale)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      const moved = readLockOwner(stale)
      if (moved !== owner) {
        try {
          linkSync(stale, lock)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
        rmSync(stale, { force: true })
        throw busy(moved)
      }
      rmSync(stale, { force: true })
    }
    throw busy(readLockOwner(lock))
  } finally {
    rmSync(candidate, { force: true })
  }
}

/** Remove the lock file only while this process still owns it. */
export function releaseLock(lock: string): void {
  if (readLockOwner(lock) === process.pid) rmSync(lock, { force: true })
}
