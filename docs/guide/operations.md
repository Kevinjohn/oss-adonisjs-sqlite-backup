# Operations

## Ace commands

| Command                                                                               | Behavior                                                                                                                       |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `node ace db:backup create`                                                           | Makes an online snapshot, runs SQLite integrity and foreign-key checks, writes the SHA-256 manifest, and publishes `READY`.    |
| `node ace db:backup list [--directory path]`                                          | Lists bundles with `READY`, in ascending bundle-name order. Listing reads publication metadata and does not verify signatures. |
| `node ace db:backup verify [--bundle name] [--directory path]`                        | Re-checks publication marker, size, SHA-256, and SQLite integrity. Defaults to the newest bundle by name.                      |
| `node ace db:backup restore-prepare --target path [--bundle name] [--directory path]` | Verifies and stages a copy at a new path without replacing the live database.                                                  |
| `node ace db:backup prune [--keep n] [--directory path]`                              | Keeps the newest verified bundles according to config `keep` or `--keep`, and clears unfinished runs.                          |
| `node ace db:upgrade [--no-schema-generate]`                                          | Applies pending Lucid migrations after the applicable pre-migration backup succeeds.                                           |

Verify and restore preparation choose the newest `READY` bundle by name before validating it. If
that bundle fails validation, they do not fall back; pass `--bundle` to select the intended recovery
point.

## Scheduled backup and pruning

After the AdonisJS application has booted, import the configured service from
`@kevinjohn/adonisjs-sqlite-backup/services/main`. An omitted or empty configured `directory`
disables configured backup operations. The standalone `BackupArchive` accepts an explicit archive
path for applications without a booted container.

For pruning inside a web process, `pruneCooperatively()` yields to the event loop between bundle
checks. Each check and the removal pass still run synchronously, and the archive lock remains held
through the scan and removal. A single slow bundle can still block requests; use Ace or a separate
worker when this work cannot run in the request process.

## Pre-migration backups

`db:upgrade` uses Lucid's primary `better-sqlite3` connection and configured migration table. It
does not create a pre-migration bundle for an in-memory database or one with no tables. Otherwise,
it creates a verified bundle in the configured archive's `pre-migration` subdirectory, or in
`<database>.backups` beside the database when no backup directory is configured. If the migration
table exists, Lucid reports at least one migration, and none are pending, it skips the backup.
Migrations begin only after backup creation, including finalization, succeeds.

The configured backup retention scan uses its resolved archive root. The separate pre-migration
directory stays outside the configured scan while it resolves to a distinct path. It can become
subject to retention if a symlink resolves it to the archive root or if you later make the
pre-migration destination the configured root. To bound a separate pre-migration archive, prune
that directory explicitly:

```sh
node ace db:backup prune --keep 3 --directory storage/backups/pre-migration
```

## Locking and filesystem boundaries

The archive lock coordinates backup and prune work. Put the archive on a local filesystem; the
lock-file protocol is not supported on NFS. `prepareDirectory()` sets the root permissions to
`0700`. Create, prune, and restore preparation reject an archive root writable by group or other
users; list and verify can read such roots.

The backup root must not contain the live database. Use WAL mode where possible. With
`requireWal: false`, a non-WAL source produces a warning; with `true`, it is rejected. The default
lock wait is zero. Create, `db:upgrade`, and cooperative prune poll without blocking the event loop;
synchronous prune and the Ace prune command block the thread while waiting for a holder in another
process, and immediately fail if the holder is an operation on the same event loop.

The host operator stops the application and confirms it through the host command.
`OperatorDatabase.databasePath(confirmServerStopped)` requires explicit confirmation and checks
that the Lucid primary connection uses `better-sqlite3` with `pool.max: 1` and an existing regular
database file. Call it before opening a connection. Then call `run(work)` on the same instance
to acquire the exclusive database lock and pass the pinned native handle to the callback. A locked
run consumes the confirmation. Confirm again before the next locked run. [Operator API](../reference/api-overview.md)
