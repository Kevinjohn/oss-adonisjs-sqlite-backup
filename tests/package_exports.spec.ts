import { rejects } from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { IgnitorFactory } from '@adonisjs/core/factories'
import { test } from '@japa/runner'
import type { SqliteBackup } from '../src/sqlite_backup.ts'

const root = new URL('../', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
const exportsMap: Record<string, string> = manifest.exports
// Each entry's public runtime names; the type entry has none.
const runtimeNames: Record<string, string[]> = {
  '.': [
    'BACKUP_ERROR_CODES',
    'BackupArchive',
    'OperatorDatabase',
    'SqliteBackup',
    'configure',
    'defineConfig',
    'errors',
    'stubsRoot',
  ],
  './types': [],
  './commands': ['getCommand', 'getMetaData'],
  './services/main': ['default'],
  './sqlite_backup_provider': ['default'],
  './testing': ['fakeSqliteBackup', 'sqliteBackupFakes'],
}

/** The service entry reads the booted application's binding, so it loads inside one. */
async function importInBootedApp(specifier: string, binding: object) {
  const ignitor = new IgnitorFactory()
    .withCoreProviders()
    .withCoreConfig()
    .create(root, { importer: (path) => import(path) })
  const app = ignitor.createApp('console')
  try {
    await app.init()
    // A stand-in binding: this checks the entry's wiring, not the service it resolves.
    app.container.bindValue('sqlite.backup', binding as SqliteBackup)
    await app.boot()
    return await import(specifier)
  } finally {
    await ignitor.terminate()
  }
}

if (process.env.TEST_BUILT_EXPORTS === '1') {
  test.group('built package exports', () => {
    test('build excludes tests and tooling directories', ({ assert }) => {
      const entries = readdirSync(new URL('../build/', import.meta.url))
      for (const directory of ['tests', 'bin']) assert.notInclude(entries, directory)
    })

    test('declares exactly the checked entry points', ({ assert }) => {
      assert.deepEqual(Object.keys(exportsMap).sort(), Object.keys(runtimeNames).sort())
    })

    for (const [subpath, target] of Object.entries(exportsMap)) {
      test(`${subpath} imports built ESM with declarations`, async ({ assert }) => {
        const declarations = target.replace(/\.js$/, '.d.ts')
        assert.match(target, /^\.\/build\/.+\.js$/)
        assert.isTrue(existsSync(new URL(declarations, root)), `${declarations} is missing`)

        const specifier = `${manifest.name}${subpath.slice(1)}`
        assert.equal(import.meta.resolve(specifier), new URL(target, root).href)
        const binding = {}
        const loaded =
          subpath === './services/main'
            ? await importInBootedApp(specifier, binding)
            : await import(specifier)
        assert.deepEqual(Object.keys(loaded).sort(), runtimeNames[subpath])
        if (subpath === './services/main') assert.strictEqual(loaded.default, binding)
      })
    }

    test('refuses deep imports of implementation modules', async () => {
      for (const path of [
        'build/src/backup_archive.js',
        'src/backup_archive.ts',
        'build/index.js',
      ]) {
        await rejects(() => import(`${manifest.name}/${path}`), {
          code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
        })
      }
    })
  })
}
