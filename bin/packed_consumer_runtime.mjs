// Runs in a production install that has only the required peers, so this proves the package
// works without the assembler and TypeScript, which must stay optional peers.
import assert from 'node:assert/strict'
import { readFile, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import Database from 'better-sqlite3'
import { IgnitorFactory } from '@adonisjs/core/factories'
import { defineConfig as defineDatabaseConfig } from '@adonisjs/lucid'

const name = '@kevinjohn/adonisjs-sqlite-backup'
const root = process.cwd()
const packageDirectory = await realpath(join(root, 'node_modules', name))
const manifest = JSON.parse(await readFile(join(packageDirectory, 'package.json'), 'utf8'))

const fromPackage = createRequire(join(packageDirectory, 'package.json'))
for (const peer of ['@adonisjs/assembler', 'typescript']) {
  assert.equal(manifest.peerDependenciesMeta[peer]?.optional, true, `${peer} must stay optional`)
  assert.throws(() => fromPackage.resolve(peer), { code: 'MODULE_NOT_FOUND' }, peer)
}

for (const [subpath, target] of Object.entries(manifest.exports)) {
  const specifier = `${name}${subpath.slice(1)}`
  assert.equal(import.meta.resolve(specifier), pathToFileURL(join(packageDirectory, target)).href)
  // The service entry reads the booted application's binding; it is imported after boot.
  if (subpath !== './services/main') await import(specifier)
}
await assert.rejects(import(`${name}/build/src/backup_archive.js`), {
  code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
})

const commands = await import(`${name}/commands`)
for (const metadata of await commands.getMetaData()) {
  assert.equal((await commands.getCommand(metadata)).commandName, metadata.commandName)
}

const live = join(root, 'live.db')
const database = new Database(live)
database.exec("CREATE TABLE items (body TEXT); INSERT INTO items VALUES ('runtime')")
database.close()

const { defineConfig } = await import(name)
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
            pool: { min: 0, max: 1 },
          },
        },
      }),
      backup: defineConfig({ directory: join(root, 'backups') }),
    },
    rcFileContents: {
      providers: [
        () => import('@adonisjs/lucid/database_provider'),
        () => import(`${name}/sqlite_backup_provider`),
      ],
    },
  })
  .create(pathToFileURL(`${root}/`))
const app = ignitor.createApp('web')
try {
  await app.init()
  await app.boot()
  const service = await app.container.make('sqlite.backup')
  const { default: imported } = await import(`${name}/services/main`)
  assert.equal(imported, service)
  imported.prepareDirectory()
  const bundle = await imported.create()
  assert.equal(imported.verify().name, bundle.name)
} finally {
  await app.terminate()
}
