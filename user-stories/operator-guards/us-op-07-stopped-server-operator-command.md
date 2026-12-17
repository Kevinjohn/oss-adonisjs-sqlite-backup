# US-OP-07 — Run a stopped-server operator command

As a host operator, I want to check the operator preconditions of a custom Ace command with `OperatorDatabase` so that it changes the SQLite database only after I confirm the server is stopped and the command holds an exclusive lock on the file.

**Status:** Operator; current public API for host-written commands. The package ships no command that uses them.
**Access:** Host operator running a host-written command, with a Lucid primary connection that uses `better-sqlite3` with a pool of one.
**Entry:** A host command creating `new OperatorDatabase(db)` and calling `operator.databasePath(confirmServerStopped)` before `operator.run(work)`, typically behind a `--confirm-server-stopped` flag.
**Documentation:** [Stopped-server operator commands](../../README.md#stopped-server-operator-commands).
**Source:** [OperatorDatabase](../../src/operator.ts), [package exports](../../index.ts).
**Coverage:** [Operator tests](../../tests/operator.spec.ts).

## Acceptance criteria

| Argument               | Control          | Required/default/conditions                                                                                  |
| ---------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------ |
| `db`                   | Lucid `Database` | Required; the primary connection is checked                                                                  |
| `confirmServerStopped` | Boolean          | Required; only `true` confirms. Otherwise refuses with `Refusing without --confirm-server-stopped`           |
| `work(connection)`     | Async callback   | Required for `operator.run()`; receives the primary pool's only handle, which primary Lucid queries also use |

- `operator.databasePath(confirmServerStopped)` checks confirmation before reading connection configuration. Call it before opening a connection. It returns the existing database file path for a primary `better-sqlite3` connection with `pool.max: 1`. An absent or unsuitable configuration raises `InvalidArgumentsException`, and a blank, in-memory, URI, missing or non-regular filename, including a symlink at the final path, raises `E_BACKUP_SOURCE`. Every path check clears any earlier confirmation before running its checks.
- The host operator stops the server and confirms it through `confirmServerStopped`. `operator.run()` sets `busy_timeout = 0` and `locking_mode = EXCLUSIVE` on the primary handle and takes the lock with `BEGIN EXCLUSIVE; COMMIT`. Only `SQLITE_BUSY` lock contention becomes `errors.E_BACKUP_LOCKED` with stopped-server advice and the native error as its cause. Other setup errors retain their meaning. The original native lease remains checked out throughout `run`, including when the owning pool reaps idle connections or its connection lifetime expires. Ordinary Lucid queries and transactions on the primary connection borrow that handle in sequence. The callback finishes its transactions and leaves the handle open. A transaction the callback leaves open, through Lucid or the native handle, is rolled back when teardown closes the handle and reported as `RuntimeException` (`Operator callback left a transaction open; it was rolled back`) after any work failure, instead of leaving `run` waiting for it. An overlapping call on the same `Database` throws `RuntimeException` before taking cleanup ownership.
- `operator.run(work)` requires a successful `databasePath(true)` on the same operator instance. Otherwise it throws `InvalidArgumentsException` before opening a connection. One confirmation covers one locked run: acquiring the exclusive lock consumes it, so another `run` on the same instance needs `databasePath(true)` again. A run that fails before the lock is acquired keeps the confirmation, so the command can retry.
- After the exclusive lock is acquired, `run` attempts `db.manager.closeAll()` on success or failure. A setup failure before the lock is acquired leaves all pools available and retires only the checked-out native handle, if any. Refused owner release and Lucid and Tarn cleanup errors are reported. After the close attempts settle, a managed pool with neither observed destruction completion nor a reported client destroy rejection is identified by `errors.E_BACKUP_OPERATOR_CLEANUP`. Its message names the Lucid connection and pending `write` or `read` roles. The same error, naming the primary connection and `write`, reports a primary native handle that remains open after observed pool completion; `run` then closes the handle. One failure is thrown as observed. Multiple failures are reported in a native `AggregateError` whose `errors` array starts with the work or setup failure, if present, followed by cleanup failures in observation order. [Error diagnostics](../REFERENCE.md#error-diagnostics)

- The host receives the callback’s resolved value after successful cleanup. For a custom command that creates a backup using the pinned native handle, follow the [borrowed-source integration story](../integration/us-int-01-programmatic-backups.md) and finish any transaction first. Bundles created with the borrowed handle still use manifest format 1. [Operator implementation](../../src/operator.ts)

## User flow

```mermaid
flowchart TD
    A["Operator stops the server and runs the host command with --confirm-server-stopped"] --> B{"Confirmed, single-connection SQLite, existing file?"}
    B -->|No| C["See refusal before opening a connection"]
    B -->|Yes| P["Command starts work through the exclusive operator API"]
    P --> O{"Another operator owns this database?"}
    O -->|Yes| X2["See overlapping operator refusal"]
    O -->|No| D{"Exclusive lock obtained?"}
    D -->|No| E["See contention advice or the original setup error; resolve the cause"]
    D -->|Yes| F["Command work runs on the locked handle"]
    F --> G{"Work and pool cleanup succeeded?"}
    G -->|Yes| M["Receive the command result"]
    G -->|No| N["See work or cleanup failures, including incomplete pool teardown"]
```

## Code flow

Scope: the two public methods; the host command and its work are outside the package.

```mermaid
flowchart TD
    A["Host creates OperatorDatabase(db)"] --> B["operator.databasePath clears earlier confirmation before checking the new value"]
    B --> V{"Confirmation, primary pool and on-disk file valid?"}
    V -->|No| X["Throw before any connection is opened"]
    V -->|Yes| C["Record confirmation, return path, then host calls operator.run(work)"]
    C --> C0{"Confirmation completed on this instance?"}
    C0 -->|No| X
    C0 -->|Yes| C1{"Already active for this Database?"}
    C1 -->|Yes| X1["Throw without taking cleanup ownership"]
    C1 -->|No| D["Mark active; check out the original native handle"]
    D -->|Throws| J
    D --> S["busy_timeout 0; locking_mode EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT"]
    S -->|PRAGMA fails| P["Record that error as the lock failure"]
    S -->|SQLITE_BUSY or variant during BEGIN or COMMIT| Q["Record contention advice"]
    S -->|Other BEGIN or COMMIT failure| R["Record original setup error"]
    S -->|Succeeds| P1["Consume the confirmation; install one-handle loan pool"]
    P1 -->|Failure| I
    P1 -->|Success| H["Run callback with serialised Lucid loans of the pinned handle"]
    P --> U["Mark the handle disposed, attempt close, then release to its owner"]
    Q --> U
    R --> U
    U --> J
    H --> I
    I["Free a loan held by an open transaction and record it; destroy loan pool if created; restore owner pool; release original lease if held"]
    I --> I1["Capture pool and connection cleanup events; attempt manager.closeAll"]
    I1 --> I2["Record E_BACKUP_OPERATOR_CLEANUP for each connection with pending pool roles"]
    I2 --> I3["Close native handle if still open"]
    I3 --> J{"How many failures?"}
    J -->|More than one| K["Throw AggregateError in observation order"]
    J -->|One| L["Throw it"]
    J -->|None| M["Return run result"]
    K --> N["Finally clear active marker"]
    L --> N
    M --> N
```

**Code references:** [operator database](../../src/operator.ts), [package exports](../../index.ts), [operator tests](../../tests/operator.spec.ts), [README operator contract](../../README.md#stopped-server-operator-commands).
