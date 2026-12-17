# US-INT-02 — Coordinate a host operation with archive writers

As a host developer, I want to acquire the archive's directory lock so that a custom operation can use the same exclusion mechanism as create and prune.

**Status:** Public API.
**Access:** Host developer with write access to the prepared local backup root.
**Entry:** Instantiate `BackupArchive(directory)` and call `archive.acquireLock(timeoutMs)` on the prepared local archive. Keep the returned `DirectoryLock` referenced until calling `release()` in a finally block. The underlying handle can close if collected.
**Documentation:** [Archive locking and filesystem limits](../../README.md#limits).
**Source:** [Lock implementation](../../src/lock.ts), [archive API](../../src/backup_archive.ts), [DirectoryLock type](../../src/types.ts).
**Coverage:** [Process contention, cleanup and recovery tests](../../tests/lock.spec.ts), [damaged lock regressions](../../tests/rereview.spec.ts).

## Acceptance criteria

- The synchronous method uses zero wait by default. A timeout must be an integer between 0 and 2,147,483,647 milliseconds. Invalid values are rejected before the lock path is touched.
- Contention produces `E_BACKUP_LOCKED`. A second acquisition on the same event loop fails promptly while the first lock is held. A competing process can acquire the lock once the holder releases it or its process dies. Verification and listing can run while this lock is held.
- Release attempts close even when rollback fails. If both fail, the caller receives both diagnostics. A failed close can be retried. Releasing an already closed lock succeeds. The lock coordinates archive writers, while stopped-server database operations use the separate [operator preconditions and exclusive lock](../operator-guards/us-op-07-stopped-server-operator-command.md).
- When native acquisition reports damage, the package tries to truncate the lock file safely and retries acquisition once. Unsafe link checks or recurring damage stop recovery. The host must keep archive parents trusted and use a local filesystem.

## User flow

```mermaid
flowchart TD
    A["Request archive lock"] --> B{"Acquired?"}
    B -->|Yes| C["Run host operation"]
    B -->|No| D["Handle contention or invalid lock"]
    C --> E["Release on success or failure"]
```

## Code flow

```mermaid
flowchart TD
    A0["Host calls BackupArchive.acquireLock"] --> A["acquireLock validates timeout and lock path"]
    A --> W{"LocalLockRegistry reports a holder on this event loop?"}
    W -->|Yes| C["Raise E_BACKUP_LOCKED immediately"]
    W -->|No| B["Acquire SQLite BEGIN EXCLUSIVE transaction"]
    B -->|Busy| C
    B -->|Damaged| P{"Repair already attempted?"}
    P -->|Yes| U["Raise E_BACKUP_UNSAFE"]
    P -->|No| G["Check singly linked regular file; truncate safely"]
    G -->|Safe; retry once| A
    G -->|Refused| H["Throw"]
    B -->|Other error| H
    B -->|Held| D["Register the native handle and return DirectoryLock"]
    D --> E["release attempts rollback then close"]
    E -->|Close failed| F["Report close error, or both errors if rollback failed; allow retry"]
    E -->|Close succeeds| I["Mark released; throw rollback error if any"]
    I --> J["Later release is a no-op"]
```

**Code references:** [Archive method](../../src/backup_archive.ts), [lock implementation](../../src/lock.ts).
