# SQLite Backup for AdonisJS

[![coverage](https://codecov.io/gh/Kevinjohn/oss-adonisjs-sqlite-backup/branch/main/graph/badge.svg)](https://app.codecov.io/gh/Kevinjohn/oss-adonisjs-sqlite-backup)

[![checks](https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/actions/workflows/checks.yml/badge.svg?branch=main)](https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/actions/workflows/checks.yml)
[![Node.js 24.11.1+](https://img.shields.io/badge/node-%3E%3D24.11.1-339933)](package.json)
[![AdonisJS 7](https://img.shields.io/badge/AdonisJS-7-5a45ff)](https://adonisjs.com)

> Latest pre-release: [v0.11.6](https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/tree/v0.11.6). Install from GitHub releases.

SQLite backup and safe upgrade tooling for AdonisJS 7 Lucid apps (`better-sqlite3`):

- Verified, immutable backup bundles
- Pre-migration upgrades (`node ace db:upgrade`)
- Prepare-only restore that never touches the live database

Copying a live SQLite file with `cp` risks silent corruption if a writer or WAL checkpoint is in
flight, and restoring directly over the live database leaves no safety net if the backup is broken.
This package takes an online SQLite snapshot, runs `integrity_check` and `foreign_key_check`, writes
a read-only bundle with a SHA-256 manifest and `READY` marker, and stages restores to a separate
verified file so you switch over only when ready.

## Why use it

- **Verified before publication.** Every bundle passes SQLite integrity + foreign-key checks and
  records its SHA-256 hash and any migration metadata before `READY` is written.
- **Safe pre-migration upgrades.** `node ace db:upgrade` backs up a file-backed database with
  tables before running pending Lucid migrations. A backup failure stops the upgrade before migrations.
- **Prepare-only restore.** `restore-prepare` copies and re-verifies a bundle to a new path and
  refuses to overwrite your live database or its `-wal`/`-shm` sidecars.
- **Stopped-server operator lock.** `OperatorDatabase` acquires an exclusive SQLite lock for
  maintenance scripts that require the server to be stopped.
- **Programmatic + CLI + test fakes.** Use the `db:backup` / `db:upgrade` Ace commands, the
  `sqlite.backup` service (`@kevinjohn/adonisjs-sqlite-backup/services/main`), standalone
  `BackupArchive`, or `fakeSqliteBackup(app, ...)` in tests.

## Install

To install the latest pre-release, v0.11.6, use the commands below. These commands install that
release; changes listed under `Unreleased` in the main branch's changelog are not included. It
requires Node.js 24.11.1+, AdonisJS 7, Lucid 22, `better-sqlite3` 13 and `@adonisjs/assembler` (dev
dependency for configure) on Linux/macOS (Windows is not supported)
([0.11.6 release notes](https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/releases/tag/v0.11.6)):

```sh
pnpm add https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/releases/download/v0.11.6/kevinjohn-adonisjs-sqlite-backup-0.11.6.tgz
node ace configure @kevinjohn/adonisjs-sqlite-backup
```

Set `directory` in `config/backup.ts` to a private local directory that does not contain the live database.
A sibling archive folder is valid. The generated config uses `storage/backups`. To configure it
through an environment variable such as `BACKUP_DIR`, declare that variable in your app's `start/env.ts` and read it into
`directory` in `config/backup.ts`. You can then run the commands below.

```sh
node ace db:backup create
node ace db:backup verify
node ace db:upgrade
```

## Commands

| Command                                                                               | What it does                                                                                                      |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `node ace db:backup create`                                                           | Online snapshot, `integrity_check` + `foreign_key_check`, SHA-256 manifest, `READY`                               |
| `node ace db:backup list [--directory path]`                                          | Lists `READY` bundles in ascending bundle-name order                                                              |
| `node ace db:backup verify [--bundle name] [--directory path]`                        | Re-checks `READY`, size, SHA-256 and SQLite integrity (default: newest)                                           |
| `node ace db:backup restore-prepare --target path [--bundle name] [--directory path]` | Stages and verifies a copy at `--target` without touching the live file                                           |
| `node ace db:backup prune [--keep n] [--directory path]`                              | Keeps the newest verified bundles according to config `keep` (default `7`) or `--keep` and clears unfinished runs |
| `node ace db:upgrade [--no-schema-generate]`                                          | Runs pending Lucid migrations after the [pre-migration backup check](#upgrading-a-database)                       |

Verify and restore preparation select the newest READY bundle by name before validating it.
If validation fails, use `--bundle` to select the intended recovery point explicitly.

## Service and configuration

The configured service looks for migration metadata in the selected Lucid connection's
`migrations.tableName` (default `adonis_schema`). When that table exists, the manifest records its
name, migration count and last migration. Set `keep` in `config/backup.ts` to control
retention when pruning without an explicit override. An omitted or empty `directory` disables
configured backup operations.

```ts
import backup from '@kevinjohn/adonisjs-sqlite-backup/services/main'

if (backup.config.directory) {
  backup.checkSource()
  backup.prepareDirectory()
  // On an unsigned backup host or a host with both signing and verification keys,
  // schedule await backup.create() followed by await backup.pruneCooperatively().
}
```

For apps without a booted AdonisJS container, instantiate `new BackupArchive('storage/backups')`
from `@kevinjohn/adonisjs-sqlite-backup`. For the standalone `archive.create()` method, use
`migrationsTable` to override `adonis_schema`. See the [programmatic backup guide](user-stories/integration/us-int-01-programmatic-backups.md).

For maintenance scheduled in the web process, use `await backup.pruneCooperatively()` or
`await archive.pruneCooperatively({ keep: 7 })` to let the event loop run between bundle checks.
Each individual bundle check and the removal pass still run synchronously. The archive lock
stays held throughout the scan and removal. The configured service uses the same `keep` and
`lockTimeoutMs` settings for both prune methods.

### Authenticating off-host backups

For bundles transferred through shared storage or imported from another host, configure
`authenticity` with trusted Ed25519 keys kept outside the archive. Load the keys from a protected
host directory or secret store. On the host that creates backups, set both keys in `config/backup.ts`.

```ts
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { defineConfig } from '@kevinjohn/adonisjs-sqlite-backup'

export default defineConfig({
  directory: 'storage/backups',
  authenticity: {
    verificationKey: createPublicKey(readFileSync('/etc/backup/trusted-public.pem')),
    signingKey: createPrivateKey(readFileSync('/etc/backup/signing-private.pem')),
  },
})
```

For standalone operations, pass the same options to `new BackupArchive(directory, { authenticity })`.
Each configuration accepts one trusted `verificationKey`. On a recovery host, configure only
that key and leave create out of its schedule. A signing host must also provide the matching
`signingKey`. A private key alone is invalid.

Copy the whole bundle, including the regular 64-byte `manifest.sig` file, to a private local
archive directory before running `verify` or `restore-prepare`. The Ace `--directory` override uses
the app's configured key. The signature covers the exact bytes of `manifest.json`, whose SHA-256
checksum binds it to the database file. Keep the manifest bytes intact during transfer and select
the intended recovery point using trusted records.

When authenticity is configured, `verify` and `restore-prepare` reject missing or invalid signatures
with `E_BACKUP_INVALID`. Restore preparation checks the signature before copying to the target.
The signed manifest also records its bundle name, and each of these operations rejects a manifest
that names a different folder. A signed bundle copied under a newer name still wins default
selection by name, so `verify` and `restore-prepare` without `--bundle` fail on it with
`E_BACKUP_INVALID` and do not fall back to an older bundle. Pass `--bundle` to select the
intended recovery point. Prune does not count such a copy toward `keep`. A signed
manifest from an earlier release has no name; it is accepted only when its `createdAt` equals its
folder name's timestamp. Such a bundle created while the clock was behind the newest name fails.
Recover it through an archive configuration without authenticity, using trusted records.
Prune leaves bundles with missing or invalid signatures or unbound names in place, reports them
in `failed`, and excludes them from the keep count. An unexpected filesystem error while reading a signature can
stop prune before any removal. The list operation reads publication metadata without checking
signatures. An older unsigned format-1 bundle remains readable without `authenticity`.
When adding enforcement to an existing recovery workflow, create a fresh signed backup first.
For recovery from a prior unsigned bundle, assess its provenance and use a separate archive
configuration without authenticity only for a trusted copy. When rotating the signing key, retain
the previous trusted public key to verify and restore bundles created with that key.

Retention trusts only the configured `verificationKey`. After you enable authenticity or rotate
the key, unsigned bundles and bundles signed with the previous key fail verification. Prune leaves
them in place and reports them in `failed`, so `node ace db:backup prune` exits 1 on every run
while they remain. Move those bundle directories, keeping their names, to a separate private
archive and open it with the key that signed them:

```ts
import { createPublicKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { BackupArchive } from '@kevinjohn/adonisjs-sqlite-backup'

const previous = new BackupArchive('/srv/backups/previous-key', {
  authenticity: {
    verificationKey: createPublicKey(readFileSync('/etc/backup/previous-public.pem')),
  },
})
previous.prepareDirectory() // then move the bundle directories in
previous.verify()
previous.prune({ keep: 3 })
```

Use an archive without `authenticity` for trusted unsigned copies. A bundle that fails
verification is never eligible for deletion.

## Upgrading a database

`db:upgrade` uses Lucid's primary `better-sqlite3` connection and its configured migration table.
It runs migrations without making a bundle for an in-memory database or a database with no tables.
Otherwise it writes a verified bundle to the `pre-migration` subdirectory of the configured backup
directory, or to `<database>.backups` beside the database when no directory is configured. When the
migrations table already exists and Lucid lists at least one migration and none pending, it skips that bundle and
logs `No pending migrations; pre-upgrade backup skipped`. It uses
the same `lockTimeoutMs` and `requireWal` settings as `db:backup create`. With
[archive authentication](#authenticating-off-host-backups) enabled, it also applies that policy.
Migrations start only after backup creation resolves successfully, including create finalization.

Prune scans the resolved archive root. A separate `pre-migration` directory stays outside that
scan. Its bundles can become subject to retention if it resolves to the archive root through a
symlink or if you later use a pre-migration destination as the archive root. To bound a separate
pre-migration archive, prune that directory explicitly, for example
`node ace db:backup prune --keep 3 --directory storage/backups/pre-migration`, or
`--directory <database>.backups` when no backup directory is configured. That run also clears
unfinished bundles left by an interrupted upgrade.

## Restoring

Run `node ace db:backup restore-prepare --target path [--bundle name] [--directory path]` to stage and verify a copy.
Keep the target's parent writable only by trusted users. Review the staged copy before switching
the application to it. See the [restore preparation guide](user-stories/prepare-restore/us-op-04-prepare-restore.md).

## Stopped-server operator commands

Use `new OperatorDatabase(db)` for maintenance work that requires the application server to be
stopped. See the [operator command guide](user-stories/operator-guards/us-op-07-stopped-server-operator-command.md).

## Testing

Override service methods with `using fake = await fakeSqliteBackup(app, { list: () => [] })` from
`@kevinjohn/adonisjs-sqlite-backup/testing`. Call `(await sqliteBackupFakes(app)).restore()` in an
each-test teardown (`group.each.teardown`) so a test that fails before restoring its fake does not
leave the overrides active for later tests.

## Limits

- **Separate local directory, WAL mode.** The backup root must not contain the live database, must
  live on a local filesystem (not NFS, for `.backup.lock`), and should use WAL mode (`requireWal`).
  Create, prune and restore preparation reject group- or other-writable archive roots. List and
  verify can read those roots. `prepareDirectory()` sets the root to `0700`.
- **Run outside HTTP requests.** Bundle creation awaits the native online backup, then performs
  synchronous filesystem and database integrity checks. Pruning performs those checks for each
  `READY` bundle under the archive lock. Use Ace or a separate worker when even one synchronous
  bundle check would cause unacceptable request latency.
- **Retention counts verified bundles.** Pruning records recognized content and signature failures and leaves those bundles in place for
  inspection. Ace warns `kept invalid bundle <name>: <reason>` for those bundles and
  `could not remove <name>: <reason>` for a failed removal, and exits nonzero when it reports either. An unrecognized operational error,
  such as a disk read failure during verification, aborts the scan before removal begins.

## Errors

Import `errors` from `@kevinjohn/adonisjs-sqlite-backup`. The package codes
`E_BACKUP_LOCKED`, `E_BACKUP_SOURCE`, `E_BACKUP_INVALID`, `E_BACKUP_WRITE`, `E_BACKUP_UNSAFE`,
`E_BACKUP_NOT_FOUND`, `E_BACKUP_DISABLED`, `E_BACKUP_OPERATOR_CLEANUP` and
`E_BACKUP_PRUNE_FAILURE` all use status `500`.

## Where to go next

- [Searchable documentation](https://kevinjohn.github.io/oss-adonisjs-sqlite-backup/) and
  [documentation on GitHub](https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/blob/main/docs/index.md) cover installation, operations, recovery and the public API.
- **User stories**: [user-stories/README.md](user-stories/README.md) — source-reviewed backup,
  verify, prune, `db:upgrade`, restore-prepare and `OperatorDatabase` flows with Mermaid diagrams.
- **Design decisions**: [DECISIONS.md](DECISIONS.md) — standalone API adoption and Ace binding resolution.
- **Project files**: [CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](.github/CONTRIBUTING.md),
  [SECURITY.md](.github/SECURITY.md).

## License

[MIT](LICENSE.md)
