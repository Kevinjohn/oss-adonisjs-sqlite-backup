# US-OP-02 — List published backup bundles

As a host operator, I want to list READY bundles so that I can see available recovery points before verifying, restoring or pruning them.

**Status:** Operator; current Ace and public service and standalone archive operation.
**Access:** Operator able to read configured or explicitly selected backup directory.
**Entry:** `node ace db:backup list [--directory path]`, `backup.list(directory?)` or `archive.list()`.
**Documentation:** [Command behaviour](../../README.md#commands), [bundle listing contract](../../README.md#service-and-configuration).
**Source:** [DbBackup.run](../../commands/db_backup.ts), [SqliteBackup.list](../../src/sqlite_backup.ts), [BackupArchive.list](../../src/backup_archive.ts), [listBundles](../../src/bundles.ts).
**Coverage:** [Application command tests](../../tests/app.spec.ts), [bundle tests](../../tests/create.spec.ts).

## Acceptance criteria

| Option        | Control     | Required/default/conditions                                                     |
| ------------- | ----------- | ------------------------------------------------------------------------------- |
| `--directory` | String flag | Optional; read-only override for this operation; configured directory otherwise |

- `listBundles()` includes only real bundle directories with READY, ordered by ascending bundle name regardless of manifest `createdAt`; Ace prints bundle names.
- An existing empty directory prints no bundle names; a missing directory fails. A concurrently removed publication is skipped; a malformed publication with READY still present fails with `E_BACKUP_INVALID` and identifies the bundle.
- Listing is lock-free and does not alter bundles. The override also works when configured operations are disabled. The standalone method uses the archive instance’s directory.

- The service and the standalone archive return summaries with name, path and creation time. Ace prints names. Listing requires a regular READY marker and a regular manifest with a canonical UTC timestamp, and uses publication metadata only. It reads no signature, even with unreleased [Archive authentication](../REFERENCE.md#archive-authentication) enabled, and does not hash or open the database. Use verify before relying on a bundle. [Manifest reader](../../src/bundles.ts)

## User flow

```mermaid
flowchart TD
    A["Operator runs db:backup list"] --> B{"Use configured root or --directory?"}
    B -->|Either| C["Read backup root"]
    C --> D{"Root exists and is readable?"}
    D -->|No| E["Report directory error"]
    D -->|Yes| F{"Published summaries readable?"}
    F -->|No| I["See E_BACKUP_INVALID identifying the malformed publication"]
    F -->|Yes| G["Print READY names in ascending name order; none if empty"]
```

## Code flow

Scope: read-only listing through bundle metadata; no lock is acquired.

```mermaid
flowchart TD
    A["DbBackup.run list case"] --> B["SqliteBackup.list(directory)"]
    B --> C["requireBackupDirectory chooses override or config"]
    C --> D["listBundles"]
    S["Host calls BackupArchive.list with its instance directory"] --> D
    D --> E["listBundleDirectoryNames checks root, then filters and sorts real bundle dirs"]
    E -->|Missing or unreadable root| R["Propagate directory failure to caller"]
    E --> T
    F["READY marker filter"]
    F -->|READY absent| X["Skip entry"]
    F -->|READY present| G["readManifest validates marker, manifest and createdAt without authenticity"]
    G -->|Success| H["Collect BundleSummary"]
    G -->|READY or previously present manifest vanished| X
    G -->|Other manifest failure| I["Throw E_BACKUP_INVALID"]
    H --> T{"More candidates?"}
    X --> T
    T -->|Yes| F
    T -->|No| J["Return summaries after the full scan"]
    J -->|Ace| K["Print names"]
    J -->|API| L["Return BundleSummary array to host"]
```

**Code references:** [command](../../commands/db_backup.ts), [service](../../src/sqlite_backup.ts), [listBundles and listBundleDirectoryNames](../../src/bundles.ts), [listing contract](../../README.md#service-and-configuration).
