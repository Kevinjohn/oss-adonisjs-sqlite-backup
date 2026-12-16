# US-OP-04 — Prepare a verified restore copy

As a host operator, I want to stage and verify a selected bundle at a new path so that I can inspect a recovery copy before deliberately switching the application to it.

**Status:** Operator; current prepare-only restore operation.
**Access:** Operator who can traverse the live database path, read a backup root that is not writable by group or others (owner-only `0700` is recommended and is what `prepareDirectory()` sets), and write to an existing target folder. The package checks only that the target folder exists; keep it writable only by trusted users, because a process that can rewrite it can race or replace the staged copy ([Limits](../../README.md#limits)).
**Entry:** `node ace db:backup restore-prepare --target path [--bundle name] [--directory path]`, `backup.prepareRestore({ target, name?, directory? })` or `archive.prepareRestore({ target, livePath, name? })`.
**Documentation:** [Restoring](../../README.md#restoring).
**Source:** [DbBackup.run](../../commands/db_backup.ts), [SqliteBackup.prepareRestore](../../src/sqlite_backup.ts), [BackupArchive.prepareRestore](../../src/backup_archive.ts), [prepareRestore](../../src/restore.ts).
**Coverage:** [Restore preparation tests](../../tests/verify_restore.spec.ts), [path tests](../../tests/paths.spec.ts).

## Acceptance criteria

| Option        | Control     | Required/default/conditions                                                      |
| ------------- | ----------- | -------------------------------------------------------------------------------- |
| `--target`    | String flag | Required path; target file and sidecars must not exist; parent folder must exist |
| `--bundle`    | String flag | Optional named READY bundle; newest READY by name otherwise                      |
| `--directory` | String flag | Optional read-only backup root override; configured directory otherwise          |

- The service resolves the live path from Lucid. Standalone callers supply the live database path for the target safety check and use the archive instance’s directory. Both methods return `{ bundle, target }` on success.
- The operation refuses a backup root, including a `--directory` override, that is writable by group or others (`E_BACKUP_UNSAFE`), the live database and its `-wal`, `-shm` or `-journal` sidecars, an existing target/sidecar (including dangling symlink), missing folder, or target inside backup root.
- Give a file path without a trailing slash. The [path resolver](../../src/paths.ts) follows up to 40 symbolic links and refuses traversal through a regular file or `.` and `..` after a missing folder. The operating system can reject a shorter chain. If the SQLite driver would change the resolved filename, choose another target before retrying.
- With [Archive authentication](../REFERENCE.md#archive-authentication) enabled, a missing or invalid signature, or a signed manifest not bound to its folder name, fails with `E_BACKUP_INVALID` before any target file is copied. An explicit root override retains the app’s configured key.
- It copies exclusively to the target, sets mode `0600`, and rechecks size, SHA-256, integrity, foreign keys and migration journal against the bundle manifest. If chmod, validation or sync fails before return it attempts to remove only its own staged file. If removal also fails, a native `AggregateError` holds the staging failure first and the removal failure second, with the staging failure as its `cause`. Find the removal failure in `errors.BackupErrorDetails.get(error)?.cleanupError`. The owned file can remain. Confirm it belongs to this attempt before removing it and retrying.
- A copy error is classified and rethrown without entering the post-copy cleanup block. Identity capture and path resolution after the copy also precede that block. Inspect the chosen target before retrying because a partial or unverified file may remain.
- If the process is interrupted after creating the target but before return, a partial or unverified target may remain. Its presence does not prove verification completed; inspect the target and establish that it is the file from this attempt before removing it; do not remove a replacement owned by another process. Retry refuses an existing target.
- Success stops at a verified copy. It never replaces the live database or changes Lucid configuration. Stopping the app, switching paths, restarting and checking data remain operator decisions; retain the old file until satisfied.
- Default selection chooses the newest READY bundle by name before validation. A selection or manifest refusal happens before copying, with no fallback to older bundles. Use `--bundle` to choose the intended recovery point. The operation is lock-free; a concurrently pruned source may fail verification.

- Restore requires a regular marker and manifest and rejects a symbolic link or other non-regular database member before copying. The staged file passes byte, SQLite and optional migration checks before its file and parent directory are synced. [Restore implementation](../../src/restore.ts), [regular-file regressions](../../tests/verify_restore.spec.ts)

## User flow

```mermaid
flowchart TD
    A["Operator chooses a new target and optionally names the intended bundle"] --> B{"Backup root not group/other-writable, target safe and absent?"}
    B -->|No| C["Correct the path or permissions before retrying. No copy was made"]
    B -->|Yes| B1["Select named bundle or newest READY by name"]
    B1 --> S{"Selected bundle readable and manifest valid under configured policy?"}
    S -->|No| C
    S -->|Yes| D["Copy bundle to staged target"]
    D -->|Copy fails| CF["Report error; inspect the chosen target for a partial or unverified file before retry"]
    D -->|Copy succeeds| ID["Capture staged identity and resolve target path"]
    ID -->|Failure| CF
    ID -->|Success| E["Set mode 0600, verify staged copy and sync it and its parent"]
    E --> F{"All final steps succeed?"}
    F -->|No| G["Report failure; attempt owned staged-file cleanup"]
    G --> J{"Cleanup failed?"}
    J -->|Yes| K["Establish ownership before removing a staged file; then retry"]
    J -->|No| L["Resolve verification failure before retry"]
    F -->|Yes| H["Report staged path; live database is untouched"]
    H --> I["Operator may separately stop app, switch path and validate"]
```

## Code flow

Scope: prepare-only copy through verification; host-controlled cutover is outside the package.

```mermaid
flowchart TD
    A["DbBackup.run restore-prepare case"] --> B["Require target and call SqliteBackup.prepareRestore"]
    B --> B0["Service resolves archive and configured live source; passes configured authenticity"]
    S0["BackupArchive.prepareRestore passes target, livePath, instance directory and authenticity"] --> B1
    B0 --> B1["resolveFilesystemPath checks the target, then normalizeConfiguredSqliteFilename checks driver interpretation"]
    B1 -->|Invalid path or changed filename| X0
    B1 -->|Accepted| C["Resolve live and archive paths, then assertDirectory with requirePrivateRoot"]
    C -->|Path or root error| X0
    C --> D["Check live file, sidecars, target absence, parent and archive boundary"]
    D -->|Unsafe| X0
    D -->|Safe| SEL["requireSelectedBundle by name or newest READY by name"]
    SEL -->|Selection refused| X0["Throw before copying to target"]
    SEL -->|Selected| E["readManifest; authenticate when configured"]
    E -->|Invalid or missing marker, manifest or required signature| X0
    E -->|Passes| F["Check source is regular; copyFileSync with COPYFILE_EXCL"]
    F -->|Copy fails| X["Classify existing target, pruned or missing database; otherwise preserve error; no post-copy cleanup"]
    F -->|Copy succeeds| G1["Capture staged identity and resolved path"]
    G1 -->|Capture or resolution fails| X1["Throw before post-copy cleanup; target may remain"]
    G1 --> H{"Target stayed at intended path?"}
    H -->|No| I["Attempt removal only where matchesCreatedRestoreFile(path) confirms ownership"]
    I --> K{"Removal throws?"}
    K -->|Yes| L["Throw AggregateError with staging failure first and removal failure second; expose typed cleanup details"]
    K -->|No| M["Throw original failure"]
    H -->|Yes| G["chmod 0600, assertMatchesManifest, sync target and parent"]
    G -->|Failure| I
    G -->|Success| J["Return bundle and staged target"]
    J -->|Ace| P["Log bundle and staged path"]
    J -->|API| R["Return result to host"]
```

**Code references:** [command](../../commands/db_backup.ts), [service](../../src/sqlite_backup.ts), [prepareRestore](../../src/restore.ts), [path safety](../../src/paths.ts), [SQLite filename handling](../../src/source.ts), [README restore contract](../../README.md#restoring).
