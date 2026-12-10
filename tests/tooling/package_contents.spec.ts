import { test } from '@japa/runner'
import {
  expectedExports,
  listArchiveProblems,
  type PackedManifest,
} from '../../bin/package_contents.ts'

const makeManifest = (exports: Record<string, string>): PackedManifest => ({
  name: '@kevinjohn/adonisjs-sqlite-backup',
  version: '0.0.0',
  exports,
  peerDependencies: {},
})
const manifest = makeManifest({ ...expectedExports })
const complete = [
  'CHANGELOG.md',
  'LICENSE.md',
  'README.md',
  'package.json',
  'build/commands/commands.json',
  'build/stubs/main.js',
  'build/stubs/config/backup.stub',
  ...Object.values(expectedExports).flatMap((target) => {
    const path = target.slice(2)
    return [path, path.replace(/\.js$/, '.d.ts')]
  }),
]

test('an archive with exactly the package contents has no problems', ({ assert }) => {
  assert.deepEqual(listArchiveProblems(complete, manifest), [])
})

test('an archive missing a document or carrying private files is refused', ({ assert }) => {
  const files = [
    ...complete.filter((path) => path !== 'LICENSE.md'),
    'build/tests/app.spec.js',
    'build/bin/test.js',
    'src/types.ts',
    'DECISIONS.md',
  ]
  assert.deepEqual(listArchiveProblems(files, manifest), [
    'missing LICENSE.md',
    'unexpected build/tests/app.spec.js',
    'unexpected build/bin/test.js',
    'unexpected src/types.ts',
    'unexpected DECISIONS.md',
  ])
})

test('a packed export map that differs from the public map is refused', ({ assert }) => {
  const widened = makeManifest({ ...expectedExports, './lock': './build/src/lock.js' })
  const problems = listArchiveProblems(complete, widened)
  assert.lengthOf(problems, 1)
  assert.match(problems[0], /^exports differ/)
})
