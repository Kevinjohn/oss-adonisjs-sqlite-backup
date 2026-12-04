# US-INT-03 — Override the backup service during a test

As a host developer, I want to override selected methods on the configured backup service so tests can control their results and restore the real methods afterward.

**Status:** Public API.
**Access:** Host developer with an AdonisJS application that has registered the SQLite backup provider.
**Entry:** Import `fakeSqliteBackup` from `@kevinjohn/adonisjs-sqlite-backup/testing` and await `fakeSqliteBackup(app, overrides)`; call `restore()` on `await sqliteBackupFakes(app)` to clear a lost scope.
**Documentation:** [Testing](../../README.md#testing).
**Source:** [Testing export](../../src/testing/main.ts), [Provider](../../providers/sqlite_backup_provider.ts), [Override registry](../../src/backup_fakes.ts), [Scope](../../src/backup_fake_scope.ts).
**Coverage:** [Testing fakes](../../tests/testing.spec.ts).

## Acceptance criteria

- Pass the application and a partial `SqliteBackup` override map. The helper rejects if the provider has not registered its fake registry or if that application already has an active fake.
- The container's `sqlite.backup` singleton and the boot-aware `services/main` import share the same proxy for that application. Overridden methods use the supplied implementation. Omitted members delegate to the real service. Since v0.9.0, an explicitly `undefined` override also delegates to the real service. In v0.8.0, reading that member instead returned `undefined`. Normal service resolution still requires the application's backup configuration.
- Use `using` to restore the service at scope exit or call `restore()` early. Further disposal or restoration of that scope has no effect. Standalone class instances are outside the provider's proxy.
- Call `restore()` on `await sqliteBackupFakes(app)`, for example in an each-test teardown (`group.each.teardown`), to remove the application's active fake when a test lost its scope. It has no effect when no fake is active. `sqliteBackupFakes(app)` rejects when the provider is not registered. A scope from before that call no longer removes a later fake.

## User flow

```mermaid
flowchart TD
    A["Register the backup provider and supply test overrides"] --> B{"Fake installed?"}
    B -->|No| C["Register the provider or restore the existing fake before retrying"]
    B -->|Yes| D["Exercise the application with the selected methods overridden"]
    D --> E["Restore explicitly or leave the disposable scope"]
    E --> F["Subsequent service calls use the real methods"]
    D --> G["Test fails before restoring its fake"]
    G --> H["Each-test teardown (group.each.teardown) calls restore() on sqliteBackupFakes(app)"]
    H --> F
```

## Code flow

```mermaid
flowchart TD
    A["Call fakeSqliteBackup(app, overrides)"] --> B{"Registry binding present?"}
    B -->|No| C["Throw RuntimeException"]
    B -->|Yes| D["Resolve SqliteBackupFakes and call install"]
    D --> E{"Fake already active?"}
    E -->|Yes| C
    E -->|No| F["Copy overrides and return SqliteBackupFakeScope"]
    P["Provider wraps the configured sqlite.backup singleton"] --> G{"Proxy getter finds an own, non-undefined override?"}
    F --> G
    G -->|Yes| H["Return override"]
    G -->|No| I["Read real member and bind methods to the real service"]
    F --> J{"restore or Symbol.dispose: is this scope's install still active?"}
    J -->|Yes| K["Clear overrides; later proxy reads delegate to the real service"]
    J -->|No| L["No effect; a later fake stays active"]
    R["Call sqliteBackupFakes(app)"] --> S{"Registry binding present?"}
    S -->|No| C
    S -->|Yes| T["Resolve SqliteBackupFakes"] --> U["Call restore()"]
    U --> K
```

**Code references:** [Testing export](../../src/testing/main.ts), [Provider](../../providers/sqlite_backup_provider.ts), [Service import](../../services/main.ts), [Proxy and registry](../../src/backup_fakes.ts), [Disposable scope](../../src/backup_fake_scope.ts).
