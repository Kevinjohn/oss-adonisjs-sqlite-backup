// Runs in a production install that has only the required peers, so this proves the package
// works without its optional peers (the assembler and TypeScript).
import assert from 'node:assert/strict'
import { readFile, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import Database from 'better-sqlite3'

const name = '@kevinjohn/adonisjs-sqlite-backup'
const root = process.cwd()
const packageDirectory = await realpath(join(root, 'node_modules', name))
const manifest = JSON.parse(await readFile(join(packageDirectory, 'package.json'), 'utf8'))

const fromPackage = createRequire(join(packageDirectory, 'package.json'))
for (const [peer, meta] of Object.entries(manifest.peerDependenciesMeta)) {
  if (meta.optional) assert.throws(() => fromPackage.resolve(peer), { code: 'MODULE_NOT_FOUND' })
}

for (const [subpath, target] of Object.entries(manifest.exports)) {
  const specifier = `${name}${subpath.slice(1)}`
  assert.equal(import.meta.resolve(specifier), pathToFileURL(join(packageDirectory, target)).href)
  // The service entry resolves the booted application's binding; the host fixture imports it.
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
const { BackupArchive } = await import(name)
const archive = new BackupArchive(join(root, 'backups'))
archive.prepareDirectory()
const bundle = await archive.create({ livePath: live })
assert.equal(archive.verify().name, bundle.name)
