import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from '@japa/runner'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

/** Paths `pnpm pack` would put in the package archive. */
function listPackedFiles(): string[] {
  const pack = spawnSync('pnpm', ['pack', '--dry-run', '--json'], { cwd: root, encoding: 'utf8' })
  if (pack.status !== 0) throw new Error(pack.stderr)
  return (JSON.parse(pack.stdout) as { files: { path: string }[] }).files.map((file) => file.path)
}

const rootFiles = ['CHANGELOG.md', 'LICENSE.md', 'README.md', 'package.json']

if (process.env.TEST_BUILT_EXPORTS === '1') {
  test('packs only the built package and its release documents', ({ assert }) => {
    const files = listPackedFiles()
    const unexpected = files.filter(
      (path) =>
        !rootFiles.includes(path) &&
        !(/^build\/.+\.(js|d\.ts|json|stub)$/.test(path) && !/^build\/(bin|tests)\//.test(path))
    )
    assert.deepEqual(unexpected, [])

    // Every entry point with its declarations, the Ace index and the configure stub.
    const entryPoints = Object.values(manifest.exports as Record<string, string>).flatMap(
      (target) => {
        const path = target.replace(/^\.\//, '')
        return [path, path.replace(/\.js$/, '.d.ts')]
      }
    )
    for (const path of [
      ...rootFiles,
      ...entryPoints,
      'build/commands/commands.json',
      'build/stubs/main.js',
      'build/stubs/config/backup.stub',
    ])
      assert.include(files, path)
  })
}
