# US-OP-05 — Prune older and unfinished backup bundles

As a host operator, I want to retain the newest verified recovery points and remove abandoned incomplete directories so that the backup root follows its retention policy.

**Status:** Operator; current Ace and public service and standalone archive operation.
**Access:** Operator with write access to the private configured backup root or the standalone archive root.
**Entry:** `node ace db:backup prune [--keep n]`, `backup.prune({ keep? })`, `archive.prune({ keep, lockTimeoutMs? })`, or the corresponding `pruneCooperatively` method.
**Documentation:** [Command behaviour](../../README.md#commands), [startup scheduling](../../README.md#service-and-configuration).
**Source:** [DbBackup.run](../../commands/db_backup.ts), [SqliteBackup.prune](../../src/sqlite_backup.ts), [BackupArchive.prune](../../src/backup_archive.ts), [pruneBundles](../../src/prune.ts).
**Coverage:** [Prune tests](../../tests/prune.spec.ts), [lock tests](../../tests/lock.spec.ts).

## Acceptance criteria

| Option   | Control     | Required/default/conditions                                                     |
| -------- | ----------- | ------------------------------------------------------------------------------- |
| `--keep` | Number flag | Optional; defaults to configured `keep` (default 7); must be integer at least 1 |

- Prune classifies every matching directory under the archive lock before removing anything. A directory with no READY marker is unfinished. A malformed READY marker, including a dangling symlink, marks an invalid publication.
- A regular READY marker leads to [format-1 bundle verification](../verify-bundle/us-op-03-verify-bundle.md). With [Archive authentication](../REFERENCE.md#archive-authentication) enabled, verification includes the manifest signature. Recognized content and signature failures, including missing or invalid signatures, go into `failed`. Prune leaves those publications in place and excludes them from `keep`. An unrecognized operational error, such as an underlying manifest or signature filesystem error or SQLite I/O failure, aborts before any removal, including unfinished directories.
- Prune keeps the newest `keep` verified bundles and attempts to remove every older verified bundle and every matching unfinished directory in the scan. One run can remove more than `keep` entries.
- For a READY bundle it removes READY first, syncs the bundle directory, then removes the directory. Interruption after unpublication leaves an unfinished bundle. A local permission failure during unlink or removal goes into `failed`. A bundle sync failure or unexpected removal error stops further deletion. Prune syncs the archive before releasing the lock whenever unpublication succeeded or recursive removal started.
- It touches only directories matching the bundle naming pattern. Ace warns about invalid publications and removal failures and exits nonzero when either occurs.
- Ace prune always uses the configured root; `--directory` is not accepted. If root disappears, it is not recreated during prune.

- The standalone method requires `keep`, defaults `lockTimeoutMs` to 0 and uses the archive instance’s directory. The host chooses an archive that excludes the live database. Both API methods return `removed`, `abandoned` and `failed` lists. The configured service also rejects a root containing a resolvable live database. [Archive method](../../src/backup_archive.ts), [retention scan](../../src/prune.ts), [service](../../src/sqlite_backup.ts)
- The async methods wait cooperatively for the lock and yield to the event loop before each full verification while retaining the lock. Each individual bundle is checked synchronously.
- A fatal failure after the archive may have changed carries observed progress. A lock release failure after a successful scan and removal pass also carries progress, even when there were no removals. Read it with `errors.BackupErrorDetails.get(error)?.pruneProgress`. When recording progress, prune preserves a native Error or wraps another thrown value in `errors.E_BACKUP_PRUNE_FAILURE` with that value as its `cause`. Ace reports observed removals and per-item failures. An archive sync failure also triggers a warning that removal durability is unconfirmed. [Error diagnostics](../REFERENCE.md#error-diagnostics)

## User flow

```mermaid
flowchart TD
    A["Operator runs db:backup prune"] --> B["Choose keep count or configured default"]
    B --> C{"Valid keep count, safe existing root and lock acquired?"}
    C -->|No| D["Report refusal or lock error"]
    C -->|Yes| V["Classify candidates and check published bundles under the configured verification policy"]
    V -->|Unexpected operational failure| X1["Report error and leave all directories in place"]
    V -->|Scan complete| K["Keep invalid publications in place and reserve slots for the newest verified bundles"]
    K --> E["Attempt older verified removals, then unfinished removals"]
    E -->|Unexpected deletion error| X["Report error and observed progress; exit nonzero"]
    E -->|Completed; local permission failures recorded| S{"Archive sync and lock release succeed?"}
    S -->|No| X
    S -->|Yes| F{"Any invalid bundle or removal failure?"}
    F -->|Yes| G["Warn for each bundle and exit nonzero"]
    F -->|No| H["Report removed and abandoned counts"]
```

## Code flow

Scope: prune through locked directory selection and unpublication/removal.

```mermaid
flowchart TD
    A["DbBackup.run validates any explicit keep flag"] -->|Valid or omitted| B["SqliteBackup.prune({keep})"]
    A -->|Invalid| X0["Report refusal before scanning or removing bundles"]
    B --> B1["Resolve configured root; refuse if it contains resolvable live path; pass configured authenticity"]
    B1 -->|Refused| X0
    B1 -->|Accepted| C["pruneBundles"]
    S0["BackupArchive.prune passes keep, lock timeout, instance directory and authenticity"] --> C
    AS["pruneCooperatively from the service or archive"] --> D
    C --> D["Validate keep and assertDirectory, then acquireLock or await waitForArchiveLock"]
    D -->|Invalid keep, unsafe or missing root, or lock failure| X0
    D -->|Lock acquired| E["listBundleDirectoryNames in name order"]
    E --> L{"Inspect next READY marker with lstatSync"}
    L -->|Missing| U["Track unfinished"]
    L -->|Malformed| N["Record in failed and preserve"]
    L -->|Regular file| P0["Yield to the event loop in async prune"]
    P0 --> V["checkBundleForRetention authenticates manifest when configured and validates format-1 content"]
    V -->|Recognized content or authentication failure| N
    V -->|Verified| W["Track verified"]
    U --> L
    N --> L
    W --> L
    L -->|Scan complete| F["Select older verified bundles and all unfinished entries"]
    E -->|Unexpected scan error| I
    L -->|Unexpected marker error| I
    V -->|Unexpected operational error| I
    F --> G{"Next removal?"}
    G -->|Older verified entry| G1["Call remove(name, result.removed)"]
    G -->|Older verified exhausted; next unfinished entry| G2["Call remove(name, result.abandoned)"]
    G1 --> H["If READY exists, unlink it and sync bundle; then rmSync directory"]
    G2 --> H
    H -->|Success| HR["Push name into the supplied result list"]
    HR --> G
    H -->|Permission failure during unlink or removal| Y["Record in failed and continue"]
    H -->|Unexpected deletion or bundle sync error| S["Sync archive if unpublished or recursive removal started"]
    Y --> G
    G -->|Both loops complete| S
    S --> I["Attempt lock release"]
    I -->|Fatal error| T["Combine operation and cleanup failures if both occurred"]
    T --> P{"Archive may have changed, or lock release failed alone?"}
    P -->|Yes| P1["withPruneProgress preserves native Error or wraps value as E_BACKUP_PRUNE_FAILURE"]
    P1 --> X["Throw failure"]
    P -->|No| X
    X -->|Ace| Q1["DbBackup.completed reports failure and any recorded diagnostics"]
    X -->|API| R1["Propagate error to caller"]
    I -->|No fatal error| J["Return PruneResult"]
    J -->|Ace| Q["Log counts and warn and set exitCode on per-item failures"]
    J -->|API| R["Return result to host"]
```

**Code references:** [command](../../commands/db_backup.ts), [service](../../src/sqlite_backup.ts), [pruneBundles](../../src/prune.ts), [bundle verification](../../src/bundles.ts), [SQLite checks](../../src/checks.ts), [lock](../../src/lock.ts), [prune tests](../../tests/prune.spec.ts).
