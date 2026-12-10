# Runtime and errors

## Runtime boundaries

Bundle creation waits for the native online SQLite backup and then performs synchronous filesystem
and database integrity checks. Pruning performs checks for each published bundle while holding the
archive lock. Run these operations with Ace or a separate worker when even one synchronous bundle
check would make request latency unacceptable.

The archive must be on a local filesystem because its lock file is not supported on NFS. Its root
must not contain the live database; a sibling archive folder is valid. Protect it from group and
other-user writes, and restrict the target parent during restore preparation. `prepareDirectory()`
sets the archive root to `0700`.

## Retention results

Prune removes only verified bundles beyond the retention count. Recognized content and signature
failures remain for inspection and appear in the `failed` result. The Ace command reports invalid
bundles and failed removals and exits nonzero when either is present. Unexpected operational errors,
such as a disk read failure during verification, abort the scan before removal begins.

## Package errors

Import the `errors` namespace from `@kevinjohn/adonisjs-sqlite-backup`. The package error codes and
their HTTP status are:

| Code                        | Meaning                                                              |
| --------------------------- | -------------------------------------------------------------------- |
| `E_BACKUP_LOCKED`           | Another operation holds the archive lock.                            |
| `E_BACKUP_SOURCE`           | A SQLite source failed operational requirements.                     |
| `E_BACKUP_INVALID`          | A bundle or staged copy failed verification.                         |
| `E_BACKUP_WRITE`            | A durable file write made no progress.                               |
| `E_BACKUP_UNSAFE`           | A path, archive layout, or operation failed a safety check.          |
| `E_BACKUP_NOT_FOUND`        | The selected bundle or archive root was not found.                   |
| `E_BACKUP_DISABLED`         | Configured backup operations are disabled.                           |
| `E_BACKUP_OPERATOR_CLEANUP` | Managed database pools did not complete operator teardown.           |
| `E_BACKUP_PRUNE_FAILURE`    | Pruning failed with a non-`Error` value after progress was recorded. |

All listed package codes use status `500`. Configuration mistakes during Lucid source lookup may
instead use AdonisJS `InvalidArgumentsException`.

## Public exports

The generated [API reference](api/index.md) is built from every public export-map source: the root package,
types, Ace commands, configured service, provider and test helpers. It includes the standalone
`BackupArchive` and `OperatorDatabase` APIs and the configured `SqliteBackup` service.
