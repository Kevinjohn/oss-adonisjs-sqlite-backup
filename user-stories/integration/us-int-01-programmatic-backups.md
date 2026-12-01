# US-INT-01 — Run backups from a host application

As an application developer, I want to create a bundle from an existing SQLite handle or a configured file so that a host-run job can publish a recovery point and retain control of its connection.

**Status:** Public API.
**Access:** Host developer with an existing private root and a readable file-backed SQLite source.
**Entry:** Resolve the container singleton `sqlite.backup`, import the boot-aware `@kevinjohn/adonisjs-sqlite-backup/services/main`, construct `new SqliteBackup(config, database)`, or use `new BackupArchive(directory).create(options)`. On unreleased source builds, the archive constructor also accepts `{ authenticity }` as a second argument.
**Documentation:** [Service and configuration](../../README.md#service-and-configuration).
**Source:** [Service](../../src/sqlite_backup.ts), [standalone archive](../../src/backup_archive.ts).
**Coverage:** [Adoption scenarios](../../tests/adoption.spec.ts), [application tests](../../tests/app.spec.ts).

## Acceptance criteria

- A host can call `checkSource()` to resolve and open its configured file read-only, probe the schema and close the probe without creating a bundle. The application chooses when to perform this check. `livePath()` resolves the selected connection on each call. Both require an enabled directory.
- Prepare the private root with `backup.prepareDirectory()` or `archive.prepareDirectory()` before calling create directly. With no handle, the service opens the configured file. Standalone callers supply `livePath`. The package attempts to close its own handle on success and failure and reports cleanup errors.
- With `backup.create({ database })` or `archive.create({ source: { database } })`, the main file comes from the supplied handle. An unreadable or memory-only handle, an active transaction or a source under the archive root is refused. The caller keeps the handle and its settings. Create reads the main migration journal even with temporary tables or BigInt-mode results.
- Service `create` accepts optional `now` and `database`; without a handle it resolves the configured source. The standalone archive takes `directory` at construction. Its `create` method requires exactly one of `livePath` or `source: { database }`; supplying both or neither raises `InvalidArgumentsException` before archive locking. Optional `migrationsTable` defaults to `adonis_schema`, `lockTimeoutMs` to 0, `requireWal` to false and `now` to `Date.now`. The service derives the migration table and policy from its configuration. Both entry points use the unreleased [Archive authentication](../REFERENCE.md#archive-authentication) policy configured on the service or archive. With only a public key, create refuses before it acquires a lock.
- Await the result to obtain the name, path, UTC creation time, manifest and warnings. READY can become visible before the promise resolves. A late finalization failure rejects the promise even if cleanup leaves READY in place. A non-`Error` primary failure combined with cleanup failure can reject with `AggregateError`. The [create story](../create-bundle/us-op-01-create-bundle.md#code-flow) traces shared publication checks and cleanup. The returned name can select a bundle for [verification](../verify-bundle/us-op-03-verify-bundle.md) or [restore preparation](../prepare-restore/us-op-04-prepare-restore.md).

## User flow

```mermaid
flowchart TD
    A["Prepare private archive"] --> P{"Unreleased authentication enabled?"}
    P -->|Yes| K["Configure trusted public key and matching private key to create"]
    P -->|No| B
    K --> B{"Use an existing connection?"}
    B -->|Yes| C["Pass file-backed handle outside a transaction"]
    B -->|No| D["Select live file"]
    C --> E["Await create"]
    D --> E
    E --> F{"Create resolved successfully?"}
    F -->|Yes| G["Record bundle and warnings"]
    F -->|No| H["Inspect failure and any cleanup diagnostics"]
```

## Code flow

Scope: source selection through the shared [create publication and cleanup flow](../create-bundle/us-op-01-create-bundle.md#code-flow).

```mermaid
flowchart TD
    A["Host calls SqliteBackup.create or BackupArchive.create"] -->|Service| B["Require configured root and select connection policy"]
    A -->|Standalone| S["Use the archive instance directory"]
    B -->|Borrowed handle| P["Pass source.database and configured authenticity"]
    B -->|File| E0["Resolve Lucid livePath and pass configured authenticity"]
    S -->|Invalid keys at construction| R["Raise InvalidArgumentsException"]
    S -->|Call create| T["Pass options with instance directory and authenticity"]
    P --> K
    E0 --> K
    T --> K["createBundle checks authenticity and requires a signing key if enabled; then requires exactly one source"]
    K -->|Refused| R
    K -->|Borrowed handle| D["createBundle uses requireBorrowedSourcePath"]
    K -->|File| E["createBundle resolves livePath on disk"]
    D --> F["createBundle checks private root and source layout and awaits acquireCreateLock"]
    E --> F
    F -->|Refused| X["Return the failure without attempting lock release"]
    F -->|Acquired| G["Use borrowed handle or open owned source; join the shared publication and cleanup flow"]
    G -->|Success| H["Return CreateResult to the host"]
    G -->|Failure| I["Propagate failure and cleanup diagnostics, including AggregateError when applicable"]
```

**Code references:** [Service](../../src/sqlite_backup.ts), [archive](../../src/backup_archive.ts), [source lookup](../../src/source.ts), [create](../../src/bundles.ts).
