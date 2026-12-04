# US-OP-05 — Prune older and unfinished backup bundles

As a host operator, I want to retain the newest verified recovery points and remove abandoned incomplete directories so that the backup root follows its retention policy.

**Status:** Operator; current Ace and public service and standalone archive operation.
**Access:** Operator with write access to the private configured backup root, the `--directory` root or the standalone archive root.
**Entry:** `node ace db:backup prune [--keep n] [--directory path]`, `backup.prune({ keep?, directory? })`, `archive.prune({ keep, lockTimeoutMs? })`, or the corresponding `pruneCooperatively` method with the same options.
**Documentation:** [Command behaviour](../../README.md#commands), [startup scheduling](../../README.md#service-and-configuration).
**Source:** [DbBackup.run](../../commands/db_backup.ts), [SqliteBackup.prune](../../src/sqlite_backup.ts), [BackupArchive.prune](../../src/backup_archive.ts), [pruneBundles](../../src/prune.ts).
**Coverage:** [Prune tests](../../tests/prune.spec.ts), [lock tests](../../tests/lock.spec.ts), [application tests](../../tests/app.spec.ts).

## Acceptance criteria

| Option        | Control     | Required/default/conditions                                                      |
| ------------- | ----------- | -------------------------------------------------------------------------------- |
| `--keep`      | Number flag | Optional; defaults to configured `keep` (default 7); must be integer at least 1  |
| `--directory` | String flag | Optional; prunes this archive root instead of the configured one (also disabled) |

- Prune classifies every matching directory under the archive lock before removing anything. A directory with no READY marker is unfinished. A malformed READY marker, including a dangling symlink, marks an invalid publication.
- A regular READY marker leads to [format-1 bundle verification](../verify-bundle/us-op-03-verify-bundle.md). With [Archive authentication](../REFERENCE.md#archive-authentication) enabled, verification includes the manifest signature and its name binding. Recognized content and signature failures, including missing or invalid signatures and a manifest not bound to its folder name, go into `failed`. Prune leaves those publications in place and excludes them from `keep`. An unrecognized operational error, such as an underlying manifest or signature filesystem error or SQLite I/O failure, aborts before any removal, including unfinished directories.
- Prune keeps the newest `keep` verified bundles and attempts to remove every older verified bundle and every matching unfinished directory in the scan. One run can remove more than `keep` entries.
- With archive authentication, retention trusts the one configured `verificationKey`. After authentication is enabled or the key is rotated, unsigned bundles and bundles signed with the previous key stay in `failed` on every run, and Ace prune exits nonzero until the operator moves them to a separate private archive. A `BackupArchive` opened with the previous key, or without authenticity for trusted unsigned copies, verifies, restores and prunes them. A verification failure never makes a bundle eligible for removal.
- For a READY bundle it removes READY first, syncs the bundle directory, then removes the directory. Interruption after unpublication leaves an unfinished bundle. A local permission failure during unlink or removal goes into `failed`. A bundle sync failure or unexpected removal error stops further deletion. Prune syncs the archive before releasing the lock whenever unpublication succeeded or recursive removal started.
- It touches only directories matching the bundle naming pattern. Ace warns `kept invalid bundle <name>: <reason>` for an invalid publication and `could not remove <name>: <reason>` for a removal failure, and exits nonzero when either occurs.
- Ace prune and the service use the configured root unless `--directory` or `directory` names another archive, such as the [`db:upgrade` pre-migration directory](../upgrade-database/us-op-06-upgrade-database.md). The override works while configured backups are disabled and keeps the private-root check, the bundle-name filter and the live-database refusal. Nothing prunes pre-migration bundles automatically. If root disappears, it is not recreated during prune.

- The standalone method requires `keep`, defaults `lockTimeoutMs` to 0 and uses the archive instance’s directory. The host chooses an archive that excludes the live database. The synchronous API returns `PruneResult` directly. Await the cooperative API for the same `removed`, `abandoned` and `failed` lists. The configured service also rejects a root, configured or overridden, containing a resolvable live database. [Archive method](../../src/backup_archive.ts), [retention scan](../../src/prune.ts), [service](../../src/sqlite_backup.ts)
- Ace uses the synchronous service method. Synchronous acquisition fails immediately for a holder on the same event loop and may block while waiting for an external holder. The cooperative methods retry lock contention asynchronously within the timeout and yield before each full verification of a candidate with a regular READY file. Directory enumeration, individual bundle checks, deletion and final sync are synchronous. Both modes hold the same archive lock through verification, removal and final sync.
- A fatal failure after the archive may have changed carries observed progress. A lock release failure after a successful scan and removal pass also carries progress, even when there were no removals. Read it with `errors.BackupErrorDetails.get(error)?.pruneProgress`. When recording progress, prune preserves a native Error or wraps another thrown value in `errors.E_BACKUP_PRUNE_FAILURE` with that value as its `cause`. Ace reports observed removals and per-item failures. An archive sync failure also triggers a warning that removal durability is unconfirmed. [Error diagnostics](../REFERENCE.md#error-diagnostics)

## User flow

```mermaid
flowchart TD
    A["Run Ace prune or call the synchronous prune method"] --> B["Choose keep count or configured default"]
    AP["Call and await cooperative prune"] --> B
    B --> C{"Valid keep count, safe existing root and lock acquired?"}
    C -->|No| D["Report refusal or lock error"]
    C -->|Yes| V["Classify candidates and check published bundles under the configured verification policy"]
    V -->|Unexpected operational failure| X1["Attempt lock release and report error without removing bundle directories"]
    V -->|Scan complete| K["Keep invalid publications in place and reserve slots for the newest verified bundles"]
    K --> E["Attempt older verified removals, then unfinished removals"]
    E -->|Unexpected deletion error| FS["Stop removing, attempt any required archive sync and release"]
    FS --> X["Report error and any recorded progress; Ace exits nonzero"]
    E -->|Completed; local permission failures recorded| S{"Required archive sync and lock release succeed?"}
    S -->|No| X
    S -->|Yes| F{"Any invalid bundle or removal failure?"}
    F -->|Yes| G["Return failures to API caller; Ace warns and exits nonzero"]
    F -->|No| H["Return result to API caller or log counts in Ace"]
```

## Code flow

Scope: prune through locked directory selection and unpublication/removal.

```mermaid
flowchart TD
    A["DbBackup.run validates explicit keep flag and calls SqliteBackup.prune with keep and directory"] -->|Valid or omitted| B
    A -->|Invalid| X0["Refuse before scanning or removing bundles"]
    A1["Host calls SqliteBackup.prune or pruneCooperatively"] --> B
    B["SqliteBackup resolves the directory override or configured root, rejects a resolvable live source inside it and supplies configured defaults"]
    B -->|Refused| X0
    S0["BackupArchive passes instance directory and authenticity, required keep and optional lockTimeoutMs"] --> D
    B -->|Accepted| D["resolvePruneInput validates keep and private existing root"]
    D -->|Refused| X0
    D -->|Synchronous pruneBundles| LK["acquireLock with caller or configured timeout"]
    D -->|Cooperative pruneBundlesCooperatively| AK["await waitForArchiveLock with caller or configured timeout"]
    LK -->|Lock error| X0
    AK -->|Lock error| X0
    LK -->|Acquired| E
    AK -->|Acquired| E["pruneLockedArchive enumerates listBundleDirectoryNames in name order"]
    E --> L{"Inspect next READY marker with lstatSync"}
    L -->|Missing| U["Track unfinished"]
    L -->|Malformed| N["Record in failed and preserve"]
    L -->|Regular file| P0{"Which caller advances the generator?"}
    P0 -->|Synchronous| V
    P0 -->|Cooperative| AS["await setImmediate while retaining lock"]
    AS --> V["checkBundleForRetention synchronously authenticates when configured and validates format-1 content"]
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
    H -->|Unexpected deletion or bundle sync error| FX["Stop further deletion and record fatal error"]
    FX --> S
    Y --> G
    G -->|Both loops complete| S["Sync archive if unpublished or recursive removal started"]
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

**Code references:** [command](../../commands/db_backup.ts), [service](../../src/sqlite_backup.ts), [prune drivers and locked scan](../../src/prune.ts), [standalone archive](../../src/backup_archive.ts), [filesystem sync](../../src/fs.ts), [bundle verification](../../src/bundles.ts), [SQLite checks](../../src/checks.ts), [lock](../../src/lock.ts), [prune tests](../../tests/prune.spec.ts).
