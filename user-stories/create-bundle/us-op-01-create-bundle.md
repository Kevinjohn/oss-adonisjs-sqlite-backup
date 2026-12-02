# US-OP-01 — Create a verified backup bundle

As a host operator, I want to create a verified backup bundle from the configured Lucid SQLite database so that I have a checked recovery point.

**Status:** Operator; current Ace command and service operation.
**Access:** Host operator with a readable live database and private configured backup root.
**Entry:** `node ace db:backup create`; run as an operator task, not in a web request.
**Documentation:** [Command behaviour](../../README.md#commands), [service and configuration](../../README.md#service-and-configuration).
**Source:** [DbBackup.run](../../commands/db_backup.ts), [SqliteBackup.create](../../src/sqlite_backup.ts), [createBundle](../../src/bundles.ts).
**Coverage:** [Create tests](../../tests/create.spec.ts), [durability tests](../../tests/durability.spec.ts).

## Acceptance criteria

- `DbBackup.run` checks the source/root layout before preparing the configured root and calls `SqliteBackup.create()`, which resolves the configured live path, selected migration table, lock timeout, WAL requirement and optional [Archive authentication](../REFERENCE.md#archive-authentication) policy. When configured, a matching signing key is required. A verification-only configuration raises `InvalidArgumentsException` before create acquires an archive lock.
- `createBundle()` validates private directory/source layout and takes the cooperative `.backup.lock` for creation and publication. Create attempts owned-source close and any failed-bundle cleanup before releasing the lock. A lock-release-only failure leaves the published bundle in place. It relies on trusted archive parents and cooperating writers. The online copy can run while the application writes through other connections. Create refuses an active transaction on the source handle it uses. A borrowed handle stays open afterward.
- The copy is made using SQLite backup, journal and migration metadata are checked, `readDatabaseIntegrityProblem()` runs full integrity and foreign-key checks, and a read-only database file plus manifest are written before READY is durably written last. With authentication enabled, create writes `manifest.sig` for the exact manifest bytes before READY.
- Verification uses package-opened SQLite connections. SQL functions, collations or extensions registered only on the application's connection are not registered on those handles. A schema that depends on them, such as an expression index using an application-registered function, may fail verification; create fails closed and does not publish the bundle. There is no connection initialiser hook.
- The existing source journal mode is read, not changed. A non-WAL source produces a warning unless `requireWal` makes it a refusal. The backup copy is checkpointed and normalised to `journal_mode=DELETE`. A failed create cleans up its owned bundle where possible and exits nonzero. If there are multiple failures, inspect the native `AggregateError` for the first failure and later cleanup failures in order. Call `errors.BackupErrorDetails.get(error)` for typed cleanup diagnostics. A bundle may remain visible if its READY marker could not be removed.
- Create is refused with `E_BACKUP_LOCKED` when another run holds `.backup.lock` for longer than `lockTimeoutMs`, and with `E_BACKUP_UNSAFE` when the newest matching directory, including an unfinished bundle, is dated more than 24 hours after the clock; the operator fixes the clock or moves that bundle, then retries.
- `create` uses only configured backup directory; `--directory` is invalid for this operation.

- Create compares every ordered row of the source migration journal with the copy. A missing journal omits migration metadata. Unsupported metadata prevents publication. [Adoption scenarios](../../tests/adoption.spec.ts)

## User flow

```mermaid
flowchart TD
    A["Operator runs db:backup create"] --> P["Check source/root layout"]
    P --> B["Prepare configured private backup root"]
    B --> A2{"Archive authentication enabled without a signing key?"}
    A2 -->|Yes| X1["Report configuration error before acquiring the lock"]
    A2 -->|No| C["Acquire lock and open configured live SQLite source"]
    C -->|Lock busy past lockTimeoutMs| X["Refuse E_BACKUP_LOCKED; retry later"]
    C --> O{"Source readable and source handle outside a transaction?"}
    O -->|No| F
    O -->|Yes| J{"Existing source mode is WAL?"}
    J -->|No and requireWal| K["Refuse; operator resolves source configuration"]
    K --> F
    J -->|No and allowed| L["Continue without changing source journal mode"]
    L --> Y{"Newest matching directory, including unfinished, dated over 24 h ahead?"}
    J -->|Yes| Y
    Y -->|Yes| Z["Refuse E_BACKUP_UNSAFE; fix clock or move that bundle"]
    Z --> F
    Y -->|No| D["Copy, normalise copy to DELETE and verify"]
    D --> E{"All checks pass?"}
    E -->|No| F["Report failure"]
    E -->|Yes| P1["Write manifest and signature when configured"]
    P1 -->|Failure| F
    P1 -->|Success| G["Write READY last, sync and finish resource cleanup"]
    G -->|Success| H["Report warnings and bundle path"]
    G -->|Failure| F
    F --> T{"READY absent or removed?"}
    T -->|Yes| U["No bundle published"]
    T -->|No or unknown| V["Inspect cleanup error and archive before retrying; bundle may still be listed"]
```

## Code flow

Scope: Ace create operation through publication, failure cleanup and lock release. Ace opens an owned SQLite source. [Programmatic callers](../integration/us-int-01-programmatic-backups.md#code-flow) may supply a borrowed handle. `assertDirectory`, `assertSafeLayout` and `waitForArchiveLock` failures happen before the lock-owning phase and require no release.

```mermaid
flowchart TD
    A["DbBackup.run create case"] --> A1["assertSafeLayout before preparing the root"]
    A1 --> B["SqliteBackup.prepareDirectory"]
    B --> C["SqliteBackup.create"]
    C --> D["resolveSqliteSource and createBundle"]
    D --> D1["createBundle checks authenticity and requires a signing key if enabled"]
    D1 -->|Refused| X1["Throw InvalidArgumentsException before acquiring lock"]
    D1 -->|Accepted| E["assertDirectory, assertSafeLayout, await waitForArchiveLock"]
    E -->|Lock busy past lockTimeoutMs| W["Throw E_BACKUP_LOCKED"]
    E -->|Lock acquired| O["openOwnedSource for the configured live path; read journal_mode"]
    O --> O1{"Source readable and not in transaction?"}
    O1 -->|No| K0["Record source or transaction failure"]
    K0 --> V
    O1 -->|Yes| J{"Non-WAL?"}
    J -->|"Non-WAL and requireWal"| K["Throw E_BACKUP_SOURCE"]
    J -->|"Non-WAL and allowed"| L["Add warning without changing source"]
    J -->|"No, source is WAL"| Q{"Newest matching directory, including unfinished, over MAX_FUTURE_MS ahead?"}
    L --> Q
    Q -->|Yes| R["Throw E_BACKUP_UNSAFE"]
    Q -->|No| S["mkdir bundle directory; this call now owns it"]
    S --> N["Sync archive and read source migration rows"]
    N --> F["NativeDatabase.backup to db.sqlite"]
    F --> M["Checkpoint copy; set copy journal_mode DELETE"]
    M --> G["Remove copy sidecars; verify copied migration rows and readDatabaseIntegrityProblem"]
    G --> H["chmod 0400 and sync; hash file, validate metadata, write manifest and any signature, sync, then write READY and sync"]
    H --> I["Record result"]
    K --> V["Record creation failure and any owned bundle path"]
    R --> V
    S -->|failure| V
    N -->|failure| V
    F -->|failure| V
    M -->|failure| V
    G -->|failure| V
    H -->|failure| V
    I --> T["Attempt owned-source close; record any failure"]
    V --> T
    T --> U{"Owned bundle and a failure so far?"}
    U -->|Yes| P["Under the archive lock, remove READY, sync the bundle directory and attempt recursive removal"]
    U -->|No| L1["Attempt lock release; record any failure"]
    P --> L1
    L1 --> F1{"How many failures?"}
    F1 -->|One| F2["Throw the creation or cleanup failure"]
    F1 -->|More than one| F3["Throw native AggregateError in observation order with typed cleanup details"]
    F1 -->|None| F4["Return result"]
```

**Code references:** [command](../../commands/db_backup.ts), [service](../../src/sqlite_backup.ts), [createBundle](../../src/bundles.ts), [durability tests](../../tests/durability.spec.ts).
