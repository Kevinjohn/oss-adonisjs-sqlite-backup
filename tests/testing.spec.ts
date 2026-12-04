import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from '@japa/runner'
import { RuntimeException } from '@adonisjs/core/exceptions'
import { IgnitorFactory } from '@adonisjs/core/factories'
import type { ApplicationService } from '@adonisjs/core/types'
import { defineConfig as defineDatabaseConfig } from '@adonisjs/lucid'
import { defineConfig } from '../src/define_config.ts'
import { openDatabase } from '../src/native.ts'
import { SqliteBackup } from '../src/sqlite_backup.ts'
import {
  fakeSqliteBackup,
  sqliteBackupFakes,
  type SqliteBackupFake,
  type SqliteBackupFakeManager,
  type SqliteBackupOverrides,
} from '../src/testing/main.ts'
import type {
  BundleSummary,
  SqliteBackupFake as TypesSqliteBackupFake,
  SqliteBackupOverrides as TypesSqliteBackupOverrides,
} from '../src/types.ts'
import type {
  SqliteBackupFake as RootSqliteBackupFake,
  SqliteBackupOverrides as RootSqliteBackupOverrides,
} from '../index.ts'
import { commandsLoader, createTemporaryRoot } from './helpers.ts'

async function bootApp(root: string, options: { registerProvider?: boolean } = {}) {
  const { registerProvider = true } = options
  const live = join(root, 'live.db')
  const ignitor = new IgnitorFactory()
    .withCoreProviders()
    .withCoreConfig()
    .merge({
      config: {
        database: defineDatabaseConfig({
          connection: 'sqlite',
          connections: {
            sqlite: {
              client: 'better-sqlite3',
              connection: { filename: live },
              useNullAsDefault: true,
            },
          },
        }),
        backup: defineConfig({
          directory: join(root, 'backups'),
        }),
      },
      rcFileContents: {
        providers: [
          () => import('@adonisjs/lucid/database_provider'),
          ...(registerProvider ? [() => import('../providers/sqlite_backup_provider.js')] : []),
        ],
        commands: [async () => commandsLoader],
      },
    })
    .create(pathToFileURL(`${root}/`))
  const app = ignitor.createApp('console') as ApplicationService
  await app.init()
  await app.boot()
  await app.start(() => {})
  return { app, live }
}

const FAKE_BUNDLE: BundleSummary = {
  name: '2026-11-30T00-00-00-000Z-fake',
  path: '/fake/backups/2026-11-30T00-00-00-000Z-fake',
  createdAt: '2026-11-30T00:00:00.000Z',
}

test.group('testing fakes', () => {
  test('fakeSqliteBackup reaches both services/main and container lookups in a fresh app', async ({
    assert,
  }) => {
    const { root, cleanup } = createTemporaryRoot()
    try {
      const repoRoot = process.cwd()
      const script = `
        import assert from 'node:assert/strict'
        import { join } from 'node:path'
        import { pathToFileURL } from 'node:url'
        import { IgnitorFactory } from '@adonisjs/core/factories'
        import { defineConfig as defineDatabaseConfig } from '@adonisjs/lucid'
        import { defineConfig } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'src/define_config.ts')).href)}
        import { fakeSqliteBackup } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'src/testing/main.ts')).href)}

        const root = ${JSON.stringify(root)}
        const live = join(root, 'live.db')
        const ignitor = new IgnitorFactory()
          .withCoreProviders()
          .withCoreConfig()
          .merge({
            config: {
              database: defineDatabaseConfig({
                connection: 'sqlite',
                connections: {
                  sqlite: {
                    client: 'better-sqlite3',
                    connection: { filename: live },
                    useNullAsDefault: true,
                  },
                },
              }),
              backup: defineConfig({ directory: join(root, 'backups') }),
            },
            rcFileContents: {
              providers: [
                () => import('@adonisjs/lucid/database_provider'),
                () => import(${JSON.stringify(pathToFileURL(join(repoRoot, 'providers/sqlite_backup_provider.ts')).href)}),
              ],
            },
          })
          .create(pathToFileURL(root + '/'))
        const app = ignitor.createApp('console')
        await app.init()
        await app.boot()
        await app.start(() => {})

        try {
          const { default: service } = await import(${JSON.stringify(pathToFileURL(join(repoRoot, 'services/main.ts')).href)})
          const resolved = await app.container.make('sqlite.backup')
          assert.strictEqual(service, resolved)
          service.prepareDirectory()
          assert.equal(service.livePath(), live)

          {
            using _fake = await fakeSqliteBackup(app, {
              livePath: () => '/faked/live.sqlite',
            })
            assert.equal(service.livePath(), '/faked/live.sqlite')
            assert.equal(resolved.livePath(), '/faked/live.sqlite')
            assert.equal((await app.container.make('sqlite.backup')).livePath(), '/faked/live.sqlite')
            assert.deepEqual(service.list(), [])
          }

          assert.equal(service.livePath(), live)
          assert.equal(resolved.livePath(), live)
        } finally {
          await app.terminate()
        }
      `
      const output = execFileSync(
        process.execPath,
        ['--import=@poppinss/ts-exec', '--input-type=module', '-e', script],
        { encoding: 'utf8' }
      )
      assert.equal(output, '')
    } finally {
      cleanup()
    }
  })

  test('overrides container lookups and Ace commands while delegating unoverridden methods to the real service', async ({
    assert,
  }) => {
    const { root, cleanup } = createTemporaryRoot()
    const { app, live } = await bootApp(root)
    try {
      openDatabase(live).close()
      const backup = await app.container.make('sqlite.backup')
      assert.instanceOf(backup, SqliteBackup)
      assert.equal(backup.config.directory, join(root, 'backups'))
      backup.prepareDirectory()
      assert.deepEqual(backup.list(), [])

      {
        using fake = await fakeSqliteBackup(app, {
          list: () => [FAKE_BUNDLE],
        })
        assert.isFunction(fake.restore)
        assert.deepEqual(backup.list(), [FAKE_BUNDLE])
        const resolved = await app.container.make('sqlite.backup')
        assert.deepEqual(resolved.list(), [FAKE_BUNDLE])

        const ace = await app.container.make('ace')
        ace.ui.switchMode('raw')
        const command = await ace.exec('db:backup', ['list'])
        command.assertSucceeded()
        command.assertLogMatches(new RegExp(FAKE_BUNDLE.name))

        // Unoverridden methods relying on private fields still delegate to the real instance.
        assert.equal(backup.livePath(), live)
        backup.checkSource()
        backup.prepareDirectory()
        const created = await backup.create()
        assert.isString(created.name)
      }

      // Restored on scope exit: real list() sees the bundle created above.
      const bundles = backup.list()
      assert.lengthOf(bundles, 1)
      assert.notEqual(bundles[0].name, FAKE_BUNDLE.name)
    } finally {
      await app.terminate()
      cleanup()
    }
  })

  test('an undefined fake override still calls the real method', async ({ assert }) => {
    const { root, cleanup } = createTemporaryRoot()
    const { app, live } = await bootApp(root)
    try {
      const backup = await app.container.make('sqlite.backup')
      using fake = await fakeSqliteBackup(app, {
        livePath: undefined,
        list: () => [FAKE_BUNDLE],
      })
      assert.isFunction(fake.restore)
      assert.equal(backup.livePath(), live)
      assert.deepEqual(backup.list(), [FAKE_BUNDLE])
    } finally {
      await app.terminate()
      cleanup()
    }
  })

  test('restores automatically when the using block throws', async ({ assert }) => {
    const { root, cleanup } = createTemporaryRoot()
    const { app, live } = await bootApp(root)
    try {
      const backup = await app.container.make('sqlite.backup')
      let caught: unknown
      try {
        using fake = await fakeSqliteBackup(app, {
          livePath: () => '/fake/error-path.sqlite',
        })
        assert.isFunction(fake.restore)
        assert.equal(backup.livePath(), '/fake/error-path.sqlite')
        throw new Error('simulated test failure')
      } catch (error) {
        caught = error
      }

      assert.instanceOf(caught, Error)
      assert.equal(backup.livePath(), live)

      // A new fake can be installed after the previous scope unwound.
      using second = await fakeSqliteBackup(app, {
        livePath: () => '/fake/second.sqlite',
      })
      assert.equal(backup.livePath(), '/fake/second.sqlite')
      second.restore()
      assert.equal(backup.livePath(), live)
    } finally {
      await app.terminate()
      cleanup()
    }
  })

  test('early restore() is idempotent and does not clobber a later fake', async ({ assert }) => {
    const { root, cleanup } = createTemporaryRoot()
    const { app, live } = await bootApp(root)
    try {
      const backup = await app.container.make('sqlite.backup')
      using first = await fakeSqliteBackup(app, {
        livePath: () => '/fake/first.sqlite',
      })
      assert.equal(backup.livePath(), '/fake/first.sqlite')

      first.restore()
      assert.equal(backup.livePath(), live)

      using second = await fakeSqliteBackup(app, {
        livePath: () => '/fake/second.sqlite',
      })
      assert.equal(backup.livePath(), '/fake/second.sqlite')

      // Calling restore() again on the already-restored first scope must be a no-op.
      first.restore()
      assert.equal(backup.livePath(), '/fake/second.sqlite')

      second.restore()
      assert.equal(backup.livePath(), live)
    } finally {
      await app.terminate()
      cleanup()
    }
  })

  test('rejects a nested or double fake on the same application', async ({ assert }) => {
    const { root, cleanup } = createTemporaryRoot()
    const { app } = await bootApp(root)
    try {
      using first = await fakeSqliteBackup(app, { list: () => [] })
      assert.isFunction(first.restore)
      await assert.rejects(
        () => fakeSqliteBackup(app, { list: () => [FAKE_BUNDLE] }),
        RuntimeException
      )
      await assert.rejects(
        () => fakeSqliteBackup(app, { list: () => [FAKE_BUNDLE] }),
        /SQLite backup already has an active test fake for this application/
      )
    } finally {
      await app.terminate()
      cleanup()
    }
  })

  test('sqliteBackupFakes restore() clears a lost scope without letting it clear a newer fake', async ({
    assert,
  }) => {
    const { root, cleanup } = createTemporaryRoot()
    const { app, live } = await bootApp(root)
    try {
      const backup = await app.container.make('sqlite.backup')

      // Restoring with no active fake does nothing.
      const fakes = await sqliteBackupFakes(app)
      fakes.restore()
      assert.equal(backup.livePath(), live)

      // A test that loses its scope (no `using`, no restore()) leaves the fake active.
      const lost = await fakeSqliteBackup(app, { livePath: () => '/fake/lost.sqlite' })
      assert.equal(backup.livePath(), '/fake/lost.sqlite')

      fakes.restore()
      assert.equal(backup.livePath(), live)
      fakes.restore()
      assert.equal(backup.livePath(), live)

      using newer = await fakeSqliteBackup(app, { livePath: () => '/fake/newer.sqlite' })
      assert.equal(backup.livePath(), '/fake/newer.sqlite')

      // The stale scope belongs to the cleared install and leaves the newer fake active.
      lost.restore()
      assert.equal(backup.livePath(), '/fake/newer.sqlite')

      newer.restore()
      assert.equal(backup.livePath(), live)
    } finally {
      await app.terminate()
      cleanup()
    }
  })

  test('rejects installing a fake when the provider is not registered', async ({ assert }) => {
    const { root, cleanup } = createTemporaryRoot()
    const { app } = await bootApp(root, { registerProvider: false })
    try {
      await assert.rejects(() => fakeSqliteBackup(app, {}), RuntimeException)
      await assert.rejects(
        () => fakeSqliteBackup(app, {}),
        /Register the SQLite backup provider before installing a test fake/
      )
      await assert.rejects(
        () => sqliteBackupFakes(app),
        /Register the SQLite backup provider before installing a test fake/
      )
    } finally {
      await app.terminate()
      cleanup()
    }
  })

  test('isolates active fakes across two separate applications', async ({ assert }) => {
    const firstRoot = createTemporaryRoot()
    const secondRoot = createTemporaryRoot()
    const first = await bootApp(firstRoot.root)
    const second = await bootApp(secondRoot.root)
    try {
      const firstBackup = await first.app.container.make('sqlite.backup')
      const secondBackup = await second.app.container.make('sqlite.backup')

      using firstFake = await fakeSqliteBackup(first.app, {
        livePath: () => '/fake/app-one.sqlite',
      })
      assert.equal(firstBackup.livePath(), '/fake/app-one.sqlite')
      assert.equal(secondBackup.livePath(), second.live)

      using secondFake = await fakeSqliteBackup(second.app, {
        livePath: () => '/fake/app-two.sqlite',
      })
      assert.equal(firstBackup.livePath(), '/fake/app-one.sqlite')
      assert.equal(secondBackup.livePath(), '/fake/app-two.sqlite')

      firstFake.restore()
      assert.equal(firstBackup.livePath(), first.live)
      assert.equal(secondBackup.livePath(), '/fake/app-two.sqlite')

      secondFake.restore()
      assert.equal(secondBackup.livePath(), second.live)
    } finally {
      await second.app.terminate()
      await first.app.terminate()
      firstRoot.cleanup()
      secondRoot.cleanup()
    }
  })

  test('exports typed fake helpers and disposable scope contract', ({ expectTypeOf }) => {
    expectTypeOf(fakeSqliteBackup).toEqualTypeOf<
      (app: ApplicationService, overrides: SqliteBackupOverrides) => Promise<SqliteBackupFake>
    >()
    expectTypeOf(sqliteBackupFakes).toEqualTypeOf<
      (app: ApplicationService) => Promise<SqliteBackupFakeManager>
    >()
    expectTypeOf<SqliteBackupFakeManager>().toEqualTypeOf<{ restore(): void }>()
    expectTypeOf<SqliteBackupFake>().toMatchTypeOf<Disposable>()
  })

  test('defines the fake types once in ./types and re-exports them from the root and ./testing', ({
    expectTypeOf,
  }) => {
    expectTypeOf<TypesSqliteBackupFake>().toEqualTypeOf<SqliteBackupFake>()
    expectTypeOf<RootSqliteBackupFake>().toEqualTypeOf<SqliteBackupFake>()
    expectTypeOf<TypesSqliteBackupOverrides>().toEqualTypeOf<Partial<SqliteBackup>>()
    expectTypeOf<RootSqliteBackupOverrides>().toEqualTypeOf<SqliteBackupOverrides>()
  })
})
