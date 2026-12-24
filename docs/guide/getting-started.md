# Getting started

## Requirements

The package supports Node.js 24.11.1 or newer, AdonisJS 7, Lucid 22, `better-sqlite3` 13, and Linux or
macOS. Windows is unsupported. Install the latest pre-release from the release tarball; unreleased
changes on the repository's main branch are not included in that tarball.

```sh
pnpm add https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/releases/download/v0.11.4/kevinjohn-adonisjs-sqlite-backup-0.11.4.tgz
node ace configure @kevinjohn/adonisjs-sqlite-backup
```

The configure command writes `config/backup.ts`, registers the provider and package Ace commands,
and registers Lucid's command loader for schema generation. The generated config defaults to
`storage/backups` and `keep: 7`.

## Configure a private archive directory

Set `directory` to a private local directory that does not contain the live database. A sibling
directory is valid. The generated config uses `app.makePath('storage/backups')`. To read an
environment variable such as `BACKUP_DIR`, declare it in the application `start/env.ts` and read it
into `directory` in `config/backup.ts`.

```ts
import app from '@adonisjs/core/services/app'
import { defineConfig } from '@kevinjohn/adonisjs-sqlite-backup'

export default defineConfig({
  directory: app.makePath('storage/backups'),
  keep: 7,
  requireWal: false,
  lockTimeoutMs: 0,
})
```

`connection` selects the Lucid connection; if omitted, the primary connection is used. Set
`requireWal: true` to refuse sources that are not in WAL mode. `lockTimeoutMs` is the integer
millisecond wait for a competing operation, from 0 through 2,147,483,647; the default is 0.
`defineConfig` applies defaults and validates the input.

## Create and verify a bundle

```sh
node ace db:backup create
node ace db:backup verify
```

Creation takes an online SQLite snapshot, runs `integrity_check` and `foreign_key_check`, writes a
SHA-256 manifest, and publishes the bundle with a `READY` marker. The [API overview](../reference/api-overview.md)
covers standalone `BackupArchive` operations and the configured `sqlite.backup` service.

For application tests, use `fakeSqliteBackup(app, overrides)` from
`@kevinjohn/adonisjs-sqlite-backup/testing`. Restore overrides in teardown with
`(await sqliteBackupFakes(app)).restore()` so a failed test cannot leave a fake installed for later tests.
