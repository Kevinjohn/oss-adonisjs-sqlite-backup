# US-OP-05 — Prune older and unfinished backup bundles

As a host operator, I want to retain the newest verified recovery points and remove abandoned incomplete directories so that the backup root follows its retention policy.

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

- While holding the archive lock, prune verifies each READY bundle using [the bundle verification checks](../verify-bundle/us-op-03-verify-bundle.md). An invalid publication stays in place for inspection, is excluded from `keep`, and appears in `failed`. An unexpected verification error stops the operation before any removal.
- Prune keeps the newest `keep` verified bundles and attempts to remove every older verified bundle and every matching unfinished directory in the scan. One run can remove more than `keep` entries.
- For a READY bundle it removes READY first, syncs the bundle directory, then removes the directory. With trusted archive parents and cooperating writers, interruption after unpublication leaves an unfinished bundle; a failed unlink or sync is reported as a per-item failure.
- It touches only directories matching the bundle naming pattern. Ace warns about invalid publications and removal failures and exits nonzero when either occurs.
- Ace prune always uses the configured root; `--directory` is not accepted. If root disappears, it is not recreated during prune.

- The standalone method requires `keep`, defaults `lockTimeoutMs` to 0 and uses the archive instance’s directory. The host chooses an archive that excludes the live database. Both API methods return `removed`, `abandoned` and `failed` lists. The configured service also rejects a root containing a resolvable live database. [Archive method](../../src/backup_archive.ts), [retention scan](../../src/prune.ts), [service](../../src/sqlite_backup.ts)
- If archive sync or lock release fails after removals, the error includes observed progress; Ace reports observed removals, per-item failures and unconfirmed durability where applicable.

## User flow

```mermaid
flowchart TD
    A["Operator runs db:backup prune"] --> B["Choose keep count or configured default"]
    B --> C{"Valid keep count and lock acquired?"}
    C -->|No| D["Report refusal or lock error"]
    C -->|Yes| V["Verify READY bundles"]
    V -->|Unexpected error| D
    V -->|Scan complete| E["Remove older verified bundles and unfinished directories"]
    E --> S{"Archive sync and lock release succeed?"}
    S -->|No| X["Report finalisation error and observed progress; exit nonzero"]
    S -->|Yes| F{"Any invalid bundle or removal failure?"}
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
    D --> E["List bundle directories; verify READY entries and record invalid bundles"]
    E --> F["Select older verified bundles and all unfinished entries"]
    F --> G{"Entry has READY?"}
    G -->|Yes| G1["unlink READY and syncPath bundle"]
    G -->|No| G2["rmSync directory"]
    G1 --> G2
    G2 --> H["Collect removed or abandoned results; record per-item exceptions"]
    G1 -->|Failure| H
    H --> S["Sync archive if any removals"]
    E -->|Unexpected scan or verification error| I
    S --> I["Attempt lock release"]
    I -->|Fatal error| X["Throw with progress or cleanup diagnostics where applicable"]
    I -->|No fatal error| J["Return PruneResult"]
    J -->|Ace| Q["Log counts and warn and set exitCode on per-item failures"]
    J -->|API| R["Return result to host"]
```

**Code references:** [command](../../commands/db_backup.ts), [service](../../src/sqlite_backup.ts), [pruneBundles](../../src/prune.ts), [lock](../../src/lock.ts), [prune tests](../../tests/prune.spec.ts).
