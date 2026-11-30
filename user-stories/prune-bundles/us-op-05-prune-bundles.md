# US-OP-05 — Prune older and unfinished backup bundles

As a host operator, I want to retain only the newest configured number of READY bundles and remove abandoned incomplete directories so that the backup root stays within its retention policy.

**Status:** Operator; current Ace and public service and standalone archive operation.
**Access:** Operator with write access to the private configured backup root or the standalone archive root.
**Entry:** `node ace db:backup prune [--keep n]`, `backup.prune({ keep? })` or `archive.prune({ keep, lockTimeoutMs? })`.
**Documentation:** [Command behaviour](../../README.md#commands), [startup scheduling](../../README.md#service-and-configuration).
**Source:** [DbBackup.run](../../commands/db_backup.ts), [SqliteBackup.prune](../../src/sqlite_backup.ts), [BackupArchive.prune](../../src/backup_archive.ts), [pruneBundles](../../src/prune.ts).
**Coverage:** [Prune tests](../../tests/prune.spec.ts), [lock tests](../../tests/lock.spec.ts).

## Acceptance criteria

| Option   | Control     | Required/default/conditions                                                     |
| -------- | ----------- | ------------------------------------------------------------------------------- |
| `--keep` | Number flag | Optional; defaults to configured `keep` (default 7); must be integer at least 1 |

- Under the backup lock, prune keeps newest `keep` READY bundles and attempts to remove every older READY bundle plus every matching unfinished directory found in the scan. `keep` is a retention count, not a deletion or batch limit; one run can remove more than `keep` entries.
- READY controls retention membership only; prune does not verify each bundle's readability or recoverability. A damaged READY bundle still counts toward `keep`, so verify recovery points with `db:backup verify` and retain a separate known-good copy before pruning when recovery matters.
- For a READY bundle it removes READY first, syncs the bundle directory, then removes the directory. With trusted archive parents and cooperating writers, interruption after unpublication leaves an unfinished bundle; a failed unlink or sync is reported as a per-item failure.
- It touches only directories matching the bundle naming pattern. Per-bundle removals that fail are returned and warned; any failure makes command exit nonzero.
- Ace prune always uses the configured root; `--directory` is not accepted. If root disappears, it is not recreated during prune.

- Prune counts READY presence, including a publication that listing would reject for a malformed manifest. The standalone method requires `keep`, defaults `lockTimeoutMs` to 0 and uses the archive instance’s directory. The host chooses an archive that excludes the live database. Both API methods return `removed`, `abandoned` and `failed` lists. The configured service also rejects a root containing a resolvable live database. [Archive method](../../src/backup_archive.ts), [retention scan](../../src/prune.ts), [service](../../src/sqlite_backup.ts)
- If archive sync or lock release fails after removals, the error includes observed progress; Ace reports observed removals, per-item failures and unconfirmed durability where applicable.

## User flow

```mermaid
flowchart TD
    A["Operator runs db:backup prune"] --> B["Choose keep count or configured default"]
    B --> C{"Valid keep count and lock acquired?"}
    C -->|No| D["Report refusal or lock error"]
    C -->|Yes| E["Remove older READY bundles and unfinished directories"]
    E --> S{"Archive sync and lock release succeed?"}
    S -->|No| X["Report finalisation error and observed progress; exit nonzero"]
    S -->|Yes| F{"Any removal failed?"}
    F -->|Yes| G["Warn for each bundle and exit nonzero"]
    F -->|No| H["Report removed and abandoned counts"]
```

## Code flow

Scope: prune through locked directory selection and unpublication/removal.

```mermaid
flowchart TD
    A["DbBackup.run validates any explicit keep flag"] --> B["SqliteBackup.prune({keep})"]
    B --> B1["Resolve configured root; refuse if it contains resolvable live path"]
    B1 --> C["pruneBundles"]
    S0["Host supplies keep and optional lock timeout to BackupArchive.prune"] --> C
    C --> D["Validate keep, assertDirectory, acquireLock"]
    D --> E["listBundleDirectoryNames and split READY from unfinished"]
    E --> F["Select all older READY and all unfinished entries; no per-run deletion limit"]
    F --> G{"Entry has READY?"}
    G -->|Yes| G1["unlink READY and syncPath bundle"]
    G -->|No| G2["rmSync directory"]
    G1 --> G2
    G2 --> H["Collect removed or abandoned results; record per-item exceptions"]
    G1 -->|Failure| H
    H --> S["Sync archive if any removals"]
    E -->|Fatal scan failure| I
    S --> I["Attempt lock release"]
    I -->|Fatal error| X["Throw with progress or cleanup diagnostics where applicable"]
    I -->|No fatal error| J["Return PruneResult"]
    J -->|Ace| Q["Log counts and warn and set exitCode on per-item failures"]
    J -->|API| R["Return result to host"]
```

**Code references:** [command](../../commands/db_backup.ts), [service](../../src/sqlite_backup.ts), [pruneBundles](../../src/prune.ts), [lock](../../src/lock.ts), [prune tests](../../tests/prune.spec.ts).
