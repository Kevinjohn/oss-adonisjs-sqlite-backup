import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '@japa/runner'
import { listArchiveProblems, readArchive } from '../bin/package_contents.ts'

const root = fileURLToPath(new URL('../', import.meta.url))

if (process.env.TEST_BUILT_EXPORTS === '1') {
  test('the packed archive ships exactly the public exports, build output and documents', async ({
    assert,
    cleanup,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), 'sqlite_backup_pack_'))
    cleanup(() => rm(directory, { recursive: true, force: true }))
    const archive = join(directory, 'package.tgz')
    const pack = spawnSync('pnpm', ['pack', '--out', archive], { cwd: root, encoding: 'utf8' })
    assert.equal(pack.status, 0, pack.stderr)

    const { files, manifest } = readArchive(archive)
    assert.deepEqual(listArchiveProblems(files, manifest), [])
  })
}
