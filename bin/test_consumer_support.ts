/** A peer set the consumer installs: the declared floors or the newest versions in range. */
export type ConsumerProfile = 'floor' | 'latest'

/** What `pnpm test:consumer` was asked to check. */
export interface ConsumerOptions {
  profiles: ConsumerProfile[]
  /** An existing archive to check instead of building and packing the checkout. */
  archive?: string
}

export const consumerUsage =
  'Usage: pnpm test:consumer [--profile=floor|latest|all] [--package=<archive.tgz>]'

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
    const base = parseStableVersion(alternative.trim().replace(/^\^/, ''))
    if (!alternative.trim().startsWith('^') || !base)
      throw new Error(`${name}: only ^x.y.z peer ranges are supported, found "${range}"`)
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
