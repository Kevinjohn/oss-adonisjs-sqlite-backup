# Catalogue reference

Release v0.6.0 includes the standalone API and the `/testing` module. See
[the adoption decision](../DECISIONS.md#standalone-api) for the replaced exports.

## Source baseline and scope

See the [reviewed source revision](README.md) for the release baseline. Inventory covers Ace operations/options, config and provider, the container service, standalone exports, file/database effects, and operational documentation. Test links identify supporting scenarios; they do not imply execution.

At v0.11.6, the backup and restore implementation remains the same as the prior v0.11.2 source review. The test runner now fails when no Japa tests execute or when any are skipped or pending. [US-OP-08](operations/us-op-08-verify-package-and-consumers.md) owns package and packed-consumer verification, including this result contract.

## Roles and boundaries

- **Application operator:** configures the Lucid SQLite connection, backup root, startup preparation and scheduler.
- **Host operator:** runs create/list/verify/restore-prepare/prune and `db:upgrade`, and manages filesystem access. Runs host-written stopped-server commands built on `OperatorDatabase`.
- **Host developer:** invokes the service or standalone package API and owns the lifetime of any borrowed database handle.
- **Application runtime:** owns the live SQLite file and any application cutover to a staged recovery copy.

The package exposes commands and APIs, not a graphical application workflow. `restore-prepare` writes a verified copy to a new path and does not replace the live database or switch Lucid configuration. Stopping the application, selecting the staged file, restarting and validating are host decisions.

## Availability and evidence

**Operator** marks setup and host commands. **Public API** is this catalogue’s Current equivalent for developer-owned integration through the service or standalone exports. CLI and default service create/source checks require a configured Lucid SQLite file. Service `create({ database })` can instead use a supplied SQLite handle with the configured backup root; `BackupArchive.create()` accepts an explicit source and uses the instance’s directory. List and verify need only the selected backup root; restore preparation also resolves the live path for safety. A nonempty configured directory enables configured operations; list/verify/restore/prune root overrides work while configured backups are disabled. Source-reviewed availability does not establish that any runtime backup or recovery was exercised; linked tests identify existing scenarios.

## Source map

| Capability             | Ace/service entry                                                                                                                          | Implementation and contract                                                               |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Configure and prepare  | [configure](../configure.ts), [provider](../providers/sqlite_backup_provider.ts)                                                           | [defineConfig](../src/define_config.ts), [directory](../src/directory.ts)                 |
| Create                 | [DbBackup.run](../commands/db_backup.ts), [SqliteBackup.create](../src/sqlite_backup.ts), [BackupArchive.create](../src/backup_archive.ts) | [createBundle](../src/bundles.ts), [checks](../src/checks.ts), [lock](../src/lock.ts)     |
| List                   | [DbBackup.run](../commands/db_backup.ts), [SqliteBackup.list](../src/sqlite_backup.ts), [BackupArchive.list](../src/backup_archive.ts)     | [listBundles](../src/bundles.ts)                                                          |
| Verify                 | [SqliteBackup.verify](../src/sqlite_backup.ts), [BackupArchive.verify](../src/backup_archive.ts)                                           | [verifyBundle and manifest checks](../src/bundles.ts)                                     |
| Prepare restore        | [SqliteBackup.prepareRestore](../src/sqlite_backup.ts), [BackupArchive.prepareRestore](../src/backup_archive.ts)                           | [prepareRestore](../src/restore.ts), [path resolution](../src/paths.ts)                   |
| Upgrade                | [DbUpgrade.run](../commands/db_upgrade.ts)                                                                                                 | [preMigrationBackupDirectory](../src/upgrade.ts), [createBundle](../src/bundles.ts)       |
| Operator preconditions | [package index](../index.ts)                                                                                                               | [OperatorDatabase](../src/operator.ts)                                                    |
| Test service overrides | [fakeSqliteBackup and sqliteBackupFakes](../src/testing/main.ts), [provider](../providers/sqlite_backup_provider.ts)                       | [Proxy registry](../src/backup_fakes.ts), [disposable scope](../src/backup_fake_scope.ts) |
| Prune                  | [SqliteBackup.prune](../src/sqlite_backup.ts), [BackupArchive.prune](../src/backup_archive.ts)                                             | [synchronous and cooperative drivers](../src/prune.ts)                                    |
| Package verification   | [test runner](../bin/test.ts), [consumer CLI](../bin/test_consumer.ts), [release gate](../bin/release_check.sh)                            | [contributor checks](../.github/CONTRIBUTING.md)                                          |

Standalone exports are in [the package index](../index.ts). The package root and `/types` expose `NativeDatabase`, `DirectoryLock`, `BackupErrorCode`, `SqliteBackupFake`, `SqliteBackupOverrides` and `SqliteBackupFakeManager` from [the shared types module](../src/types.ts). The [error module](../src/errors.ts) lists the recognised codes used by Ace. The [README](../README.md) is the user-facing contract for limitations, error codes and the fact that restore is preparation only.

## Archive authentication

Opt-in archive authentication is available from v0.8.0.

`authenticity` defaults to omitted. Set it in `config/backup.ts` with `defineConfig`, or in the second
argument to `new BackupArchive(directory, { authenticity })`. It requires one Ed25519 public
`verificationKey` as a Node.js `KeyObject`. An optional `signingKey` must be the matching Ed25519
private `KeyObject`. Supplying the private key alone is invalid. Config validation and the service and archive constructors reject invalid
keys with `InvalidArgumentsException`. A public key alone enables authenticated verification,
restore preparation and retention, while create requires both keys and refuses before acquiring
the archive lock. Keep trusted keys outside the archive. For loading keys, transfer, prior unsigned
bundles and key rotation, see [Authenticating off-host backups](../README.md#authenticating-off-host-backups).

In authenticated mode, create signs the exact bytes of `manifest.json` and writes the detached
`manifest.sig` as a regular 64-byte file before publishing READY. The manifest stays format 1. Readers authenticate its
bytes with the configured public key and use its SHA-256 digest and size to check the database.
SQLite integrity, foreign-key and any recorded migration checks still apply. The signature proves
the manifest came from a holder of the signing key. Select the intended recovery point through
trusted records. A root override on verify or restore preparation retains the application’s
configured key.

Verify and restore preparation refuse missing, non-regular, unreadable or invalid signatures
with `E_BACKUP_INVALID`. Create writes the bundle name into the signed manifest. Under
authenticity, verify, restore preparation and retention refuse a manifest whose `name` differs
from its folder with `E_BACKUP_INVALID`. A signed bundle copied under a newer name still wins
default selection, so verify and restore preparation fail on it without falling back; select the
intended recovery point by name. Retention does not count it toward `keep`. A signed manifest without `name`, written by an earlier release,
is accepted only when its `createdAt` equals the timestamp of its folder name. Retention records
missing or invalid signatures and unbound names in `failed` and excludes those publications from
`keep`. An underlying unexpected filesystem error while reading a
signature can still abort the scan before removal. With authenticity omitted, verify, restore
preparation and retention use their existing format-1 content checks without reading the signature.
Listing reads publication metadata without authenticating it in either mode.

Implementation: [key validation and signature check](../src/authenticity.ts), [configuration types](../src/types.ts),
[configured service](../src/sqlite_backup.ts), [standalone archive](../src/backup_archive.ts) and
[bundle publication and verification](../src/bundles.ts). Supporting scenarios are in
[authentication tests](../tests/authenticity.spec.ts) and [Ace tests](../tests/app.spec.ts).

## Create guarantees and recovery

`createBundle()` reads the live source journal mode without changing it. A non-WAL source is
allowed with a warning unless `requireWal` is enabled, in which case create refuses. Only the
backup copy is checkpointed and changed to `journal_mode=DELETE`. The copied migration rows must
match the journal read from the source before copying; the copy must pass integrity and foreign-key checks before the
read-only database and SHA-256 manifest are written. With authenticity configured, create also writes
the detached signature. `READY` is written last, so only a checked,
published bundle is visible to readers. Create can still fail during subsequent sync,
owned-source close or lock release.

After acquiring the archive lock, `createBundle()` closes any source handle it opened. If creation
or source close fails, it attempts to remove a bundle directory this call owns while still holding
the lock. It unlinks READY and syncs the bundle directory before recursive removal. If READY cannot
be removed, readers may still see the bundle. A later `prune` can remove an unfinished bundle.
The function then attempts lock release. A release-only failure leaves the published bundle in place.

A single failure is propagated. Multiple failures are reported in a native `AggregateError`.
The original operation failure, or the first cleanup failure when creation succeeded, is first in
`errors` and is also the `cause`. Later cleanup failures follow in observation order. Call
`errors.BackupErrorDetails.get(error)` for typed bundle and native cleanup diagnostics.
`db:backup create` and `db:upgrade` report the original failure and its recorded cleanup
diagnostics and exit nonzero. A failure before lock acquisition
has no acquired lock to release.

Implementation: [createBundle](../src/bundles.ts), [acquireLock](../src/lock.ts) and
[DbBackup.run](../commands/db_backup.ts).

## Error diagnostics

Import `errors` from the package root. Since v0.9.0, `errors.BackupErrorDetails.get(error)`
returns a typed snapshot when the operation recorded details for that thrown object, or
`undefined` otherwise. Use the accessor in place of reading diagnostics directly from
the error. The package freezes the snapshot and its diagnostic collections.

| Field                   | When present                                                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `primaryFailure.error`  | First thrown value in a compound failure recorded by the backup failure details store. It is also the aggregate's `cause`.      |
| `cleanupError`          | A filesystem cleanup failure for an owned bundle or staged restore file.                                                        |
| `resourceCleanupErrors` | Native resource cleanup failures recorded by the backup failure details store, in observation order.                            |
| `pruneProgress`         | Observed `removed`, `abandoned` and per-item `failed` results. `archiveSyncFailed` indicates that the final archive sync threw. |

Both new v0.9.0 codes are part of `BACKUP_ERROR_CODES` and `BackupErrorCode`.
`errors.E_BACKUP_PRUNE_FAILURE` wraps a non-Error value as its `cause` when prune
records progress for it. `errors.E_BACKUP_OPERATOR_CLEANUP` identifies the connection
and pending pool roles in its message. When the operator has multiple failures, inspect
the native `AggregateError.errors` array for the failures in observation order.

[Package exports](../index.ts), [error classes](../src/errors.ts), [diagnostic types](../src/types.ts),
[failure details store](../src/failure_details.ts), [prune](../src/prune.ts) and [operator teardown](../src/operator.ts).

## Operator limits

`prepareDirectory()` sets mode `0700`. Create, prune and restore preparation require a root
that group and others cannot write. List and default verify require a directory and read access
without that mode restriction. The standalone lock helper leaves root privacy to the caller.

The [README limits](../README.md#limits) require a local filesystem for the SQLite lock and trusted parent directories for backup/restore paths. Linux is tested; Windows is unsupported because directory fsync is required. `createBundle` awaits the native backup and performs synchronous file and integrity checks. Run it as operator work outside a web request. Ace prune and the synchronous APIs run the scan and deletion without yielding. The cooperative API waits asynchronously for the archive lock and yields before each eligible bundle verification. Each check and the removal pass still run synchronously. See [retention](prune-bundles/us-op-05-prune-bundles.md). A plain filesystem SQLite path is required; in-memory and `file:` URI sources are refused. No runtime platform or recovery verification is claimed by this catalogue.
