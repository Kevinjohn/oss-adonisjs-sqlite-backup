import { spawnSync } from 'node:child_process'

/** The fields of a packed `package.json` the archive checks read. */
export interface PackedManifest {
  name: string
  version: string
  exports: Record<string, string>
  peerDependencies: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
}

/** The public entry points and their built targets. Changing this map changes the public API. */
export const expectedExports: Record<string, string> = {
  '.': './build/index.js',
  './types': './build/src/types.js',
  './commands': './build/commands/main.js',
  './services/main': './build/services/main.js',
  './sqlite_backup_provider': './build/providers/sqlite_backup_provider.js',
  './testing': './build/src/testing/main.js',
}

const rootFiles = ['CHANGELOG.md', 'LICENSE.md', 'README.md', 'package.json']
// The Ace index and the configure stub have no export of their own.
const supportFiles = [
  'build/commands/commands.json',
  'build/stubs/main.js',
  'build/stubs/config/backup.stub',
]

function readTar(args: string[]): string {
  const result = spawnSync('tar', args, { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`tar ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

/** The file list and manifest of an archive itself, after any `publishConfig` rewrite. */
export function readArchive(archive: string): { files: string[]; manifest: PackedManifest } {
  const files = readTar(['-tzf', archive])
    .split('\n')
    .filter(Boolean)
    .map((path) => path.replace(/^package\//, ''))
  const manifest = JSON.parse(readTar(['-xOzf', archive, 'package/package.json']))
  return { files, manifest }
}

/** What is wrong with an archive's contents; empty when it ships exactly the package. */
export function listArchiveProblems(files: string[], manifest: PackedManifest): string[] {
  const problems: string[] = []
  if (JSON.stringify(manifest.exports) !== JSON.stringify(expectedExports))
    problems.push(`exports differ from the public map: ${JSON.stringify(manifest.exports)}`)
  const entryPoints = Object.values(expectedExports).flatMap((target) => {
    const path = target.replace(/^\.\//, '')
    return [path, path.replace(/\.js$/, '.d.ts')]
  })
  for (const path of [...rootFiles, ...entryPoints, ...supportFiles])
    if (!files.includes(path)) problems.push(`missing ${path}`)
  for (const path of files)
    if (
      !rootFiles.includes(path) &&
      !(/^build\/.+\.(js|d\.ts|json|stub)$/.test(path) && !/^build\/(bin|tests)\//.test(path))
    )
      problems.push(`unexpected ${path}`)
  return problems
}
