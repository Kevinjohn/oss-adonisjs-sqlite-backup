import { test } from '@japa/runner'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertCandidatePath,
  readSuiteArchives,
  verifyCandidate,
} from '../../bin/suite_artifacts.ts'

test('suite input rejects candidate and dependency archive substitutes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sqlite-backup-suite-artifacts-'))
  const old = { ...process.env }
  const hash = (text: string) => createHash('sha256').update(text).digest('hex')
  try {
    const candidate = join(root, 'candidate.tgz')
    writeFileSync(candidate, 'candidate bytes')
    process.env.SUITE_CANDIDATE_TARBALL = candidate
    process.env.SUITE_CANDIDATE_SHA256 = hash('candidate bytes')
    process.env.SUITE_CONSUMER_EVIDENCE = join(root, 'evidence.json')
    const archives = Array.from({ length: 11 }, (_, index) => {
      const path = join(root, `archive-${index}.tgz`)
      writeFileSync(path, `archive ${index}`)
      return {
        name: `package-${index}`,
        repository: `repo-${index}`,
        version: '1.0.0',
        commit: 'deadbeef',
        sha256: hash(`archive ${index}`),
        path,
      }
    })
    const manifest = join(root, 'archives.json')
    writeFileSync(manifest, JSON.stringify({ archives }))
    process.env.SUITE_ARCHIVES = manifest
    assertCandidatePath(candidate)
    assert.throws(() => assertCandidatePath(join(root, 'substitute.tgz')), /Conflicting/)
    assert.equal(await verifyCandidate(candidate), hash('candidate bytes'))
    const loadedArchives = await readSuiteArchives()
    assert.equal(loadedArchives.length, 11)
    process.env.SUITE_CANDIDATE_SHA256 = hash('substitute')
    await assert.rejects(verifyCandidate(candidate), /digest mismatch/)
    process.env.SUITE_CANDIDATE_SHA256 = hash('candidate bytes')
    writeFileSync(manifest, JSON.stringify({ archives: archives.slice(0, 10) }))
    await assert.rejects(readSuiteArchives(), /all 11 archives/)
    writeFileSync(
      manifest,
      JSON.stringify({
        archives: archives.map((archive, index) =>
          index === 0 ? { ...archive, sha256: hash('substitute') } : archive
        ),
      })
    )
    await assert.rejects(readSuiteArchives(), /digest mismatch/)
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key]
    Object.assign(process.env, old)
    rmSync(root, { recursive: true, force: true })
  }
})
