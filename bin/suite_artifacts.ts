import { createHash } from 'node:crypto'
import { access, readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'

export interface SuiteArchive {
  name: string
  repository: string
  version: string
  commit: string
  sha256: string
  path: string
}

export async function digest(path: string) {
  return createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
}

export async function readSuiteArchives(): Promise<SuiteArchive[]> {
  const path = process.env.SUITE_ARCHIVES
  if (!process.env.SUITE_CANDIDATE_TARBALL) return []
  for (const name of ['SUITE_CANDIDATE_SHA256', 'SUITE_ARCHIVES', 'SUITE_CONSUMER_EVIDENCE'])
    if (!process.env[name]) throw new Error(`${name} is required with SUITE_CANDIDATE_TARBALL`)
  if (!isAbsolute(path!)) throw new Error('SUITE_ARCHIVES must be an absolute path')
  const parsed: unknown = JSON.parse(await readFile(path!, 'utf8'))
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !Array.isArray((parsed as { archives?: unknown }).archives)
  )
    throw new Error('SUITE_ARCHIVES must contain an archives array')
  const archives = (parsed as { archives: unknown[] }).archives
  if (archives.length !== 11)
    throw new Error(`SUITE_ARCHIVES must contain all 11 archives; found ${archives.length}`)
  const seen = new Set<string>()
  for (const item of archives) {
    if (!item || typeof item !== 'object') throw new Error('Invalid SUITE_ARCHIVES entry')
    const archive = item as Partial<SuiteArchive>
    for (const key of ['name', 'repository', 'version', 'commit', 'sha256', 'path'] as const)
      if (typeof archive[key] !== 'string' || !archive[key])
        throw new Error(`Invalid suite archive: ${key} is required`)
    if (!isAbsolute(archive.path!))
      throw new Error(`Archive path must be absolute: ${archive.path}`)
    if (!/^[a-f0-9]{64}$/.test(archive.sha256!))
      throw new Error(`Invalid SHA-256 for ${archive.name}`)
    if (seen.has(archive.name!)) throw new Error(`Duplicate suite archive: ${archive.name}`)
    seen.add(archive.name!)
    await access(archive.path!)
    if ((await digest(archive.path!)) !== archive.sha256)
      throw new Error(`Suite archive digest mismatch: ${archive.name}`)
  }
  return archives as SuiteArchive[]
}

export async function verifyCandidate(path: string) {
  if (!isAbsolute(path)) throw new Error('SUITE_CANDIDATE_TARBALL must be an absolute path')
  const expected = process.env.SUITE_CANDIDATE_SHA256
  if (!expected || !/^[a-f0-9]{64}$/.test(expected))
    throw new Error('SUITE_CANDIDATE_SHA256 must be a lowercase SHA-256 digest')
  const actual = await digest(path)
  if (actual !== expected) throw new Error('Candidate archive digest mismatch')
  return actual
}

export function assertCandidatePath(candidatePath: string | undefined) {
  const suitePath = process.env.SUITE_CANDIDATE_TARBALL
  if (!suitePath) return
  if (candidatePath && resolve(candidatePath) !== resolve(suitePath))
    throw new Error('Conflicting --package and SUITE_CANDIDATE_TARBALL paths')
}

export async function writeSuiteEvidence(
  name: string,
  version: string,
  sha256: string,
  profile: string
) {
  const path = process.env.SUITE_CONSUMER_EVIDENCE
  if (!path) return
  if (!isAbsolute(path)) throw new Error('SUITE_CONSUMER_EVIDENCE must be an absolute path')
  await mkdir(dirname(path), { recursive: true })
  await writeFile(
    resolve(path),
    JSON.stringify(
      {
        name,
        version,
        sha256,
        profile,
        database: 'sqlite',
        archives: { [name]: sha256 },
      },
      null,
      2
    ) + '\n'
  )
}
