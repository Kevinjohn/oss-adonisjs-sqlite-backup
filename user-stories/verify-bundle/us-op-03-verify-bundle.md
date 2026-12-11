# US-OP-03 — Verify a published backup bundle

As a host operator, I want to verify a named or newest backup bundle so that I can check its marker, manifest, database bytes and SQLite integrity before relying on it, and authenticate the manifest with trusted keys configured.

**Status:** Operator; current Ace and public service and standalone archive operation.
**Access:** Operator able to read configured or explicitly selected backup directory.
**Entry:** `node ace db:backup verify [--bundle name] [--directory path]`, `backup.verify(name?, directory?)` or `archive.verify(name?)`.
**Documentation:** [Verify a backup recipe](../../docs/recipes/verify-a-backup.md), [bundle validation contract](../../README.md#errors).
**Source:** [DbBackup.run](../../commands/db_backup.ts), [SqliteBackup.verify](../../src/sqlite_backup.ts), [BackupArchive.verify](../../src/backup_archive.ts), [verifyBundle](../../src/bundles.ts).
**Coverage:** [Review tests](../../tests/review.spec.ts), [verify/restore tests](../../tests/verify_restore.spec.ts).

## Acceptance criteria

| Option        | Control     | Required/default/conditions                                             |
| ------------- | ----------- | ----------------------------------------------------------------------- |
| `--bundle`    | String flag | Optional; selects a named bundle; newest READY bundle by name otherwise |
| `--directory` | String flag | Optional read-only root override; configured directory otherwise        |

- The service accepts an archive root override. The standalone method uses the archive instance’s directory. Both API methods return the bundle name and path.
- `verifyBundle()` selects a real directory, requires READY, parses the format-1 manifest, authenticates its bytes if configured, and checks file size, SHA-256, full SQLite integrity/foreign-key checks, and optional migration metadata.
- With [Archive authentication](../REFERENCE.md#archive-authentication) enabled, a missing or invalid `manifest.sig` fails with `E_BACKUP_INVALID`. So does a signed manifest whose `name` differs from its folder, or a signed manifest without `name` whose `createdAt` is not its folder name's timestamp. An explicit root override retains the app’s configured key. Verify checks the selected bundle; it reports a failure when that bundle fails authentication.
- A `--bundle` value that is not a valid bundle name, or that names something other than a real directory (for example a file or symlink), is refused with `E_BACKUP_UNSAFE` before any check runs. A missing bundle is `E_BACKUP_NOT_FOUND`; unreadable/mismatched content is `E_BACKUP_INVALID`. If validation fails and the previously seen READY marker has disappeared, verify reports `E_BACKUP_NOT_FOUND`. Default selection chooses the newest READY bundle by name before validation and never falls back to an older bundle on error. Use `--bundle` to verify the intended recovery point. A named selection may report `E_BACKUP_INVALID` for a missing READY marker when unpublication occurs before its readiness snapshot.
- Verification is read-only and lock-free; a concurrent prune may cause the operation to fail. A successful check does not recheck READY after validation or guarantee continued publication.

- READY, manifest and database must be regular files. A format-1 manifest may omit migrations. With migration metadata, verify compares the declared main journal’s row count and final name in ID order. It counts every foreign-key violation using an iterator. Default selection reads the chosen manifest without parsing older malformed manifests. [Recovery scenarios](../../tests/adoption.spec.ts), [regular-file tests](../../tests/verify_restore.spec.ts), [SQLite checks](../../src/checks.ts)

## User flow

```mermaid
flowchart TD
    A["Operator runs verify"] --> B{"Name supplied?"}
    B -->|Yes| V{"Valid name for an existing real bundle directory?"}
    V -->|No| W["See E_BACKUP_UNSAFE or E_BACKUP_NOT_FOUND; correct the name"]
    V -->|Yes| C["Select named bundle directory"]
    B -->|No| D["Select newest READY bundle by name"]
    C --> E["Check marker, authenticate manifest if configured and check database copy"]
    D --> E
    E --> F{"All checks pass?"}
    F -->|No| G["See validation or not-found error; select another bundle explicitly if intended"]
    F -->|Yes| H["See verified bundle name"]
```

## Code flow

Scope: lock-free bundle selection and verification.

```mermaid
flowchart TD
    A["DbBackup.run verify case"] --> B["SqliteBackup.verify(name, directory)"]
    B --> C["verifyBundle with resolved root and configured authenticity"]
    S0["Host calls BackupArchive.verify with name, instance directory and authenticity"] --> C
    C --> S{"Name supplied?"}
    S -->|Yes| D["requireSelectedBundle: requireBundleTimestamp, lstat"]
    S -->|No| B1["List real bundle directories; choose newest with READY"]
    B1 -->|None| N
    B1 --> E1["Default selection was READY; for a named bundle, check current READY presence"]
    D -->|Invalid name or not a directory| X["Throw E_BACKUP_UNSAFE"]
    D -->|No entry with that name| N["Throw E_BACKUP_NOT_FOUND"]
    D --> E1
    E1 --> E["assertBundleContents calls readManifest; assertManifestSignature and name binding when configured"]
    E --> G["assertMatchesManifest checks size, sha256, integrity and optional migrations"]
    E -->|Failure| H{"Was READY and now absent?"}
    G -->|Failure| H
    H -->|Yes| I["Throw E_BACKUP_NOT_FOUND"]
    H -->|No| K["Rethrow original error"]
    G -->|Success| J["Return selected BundleLocation"]
    J -->|Ace| A1["Log verified name"]
    J -->|API| A2["Return name and path to host"]
```

**Code references:** [command](../../commands/db_backup.ts), [service](../../src/sqlite_backup.ts), [verifyBundle and assertions](../../src/bundles.ts), [checks](../../src/checks.ts), [verify tests](../../tests/verify_restore.spec.ts).
