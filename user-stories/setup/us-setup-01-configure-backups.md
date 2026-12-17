# US-SETUP-01 — Configure and prepare backup operations

As an application operator, I want to configure the Lucid connection, private backup directory and backup policy so that manual, scheduled and restore-preparation operations use a known source and root.

**Status:** Operator; current configure and service setup path.
**Access:** Application operator able to configure Lucid and manage local filesystem permissions.
**Entry:** `node ace configure @kevinjohn/adonisjs-sqlite-backup`, `config/backup.ts`, and app startup calls to `checkSource()`/`prepareDirectory()` when the resolved `backup.config.directory` is set.
**Documentation:** [Getting started](../../docs/guide/getting-started.md), [service and configuration](../../README.md#service-and-configuration).
**Source:** [configure](../../configure.ts), [provider](../../providers/sqlite_backup_provider.ts), [defineConfig](../../src/define_config.ts), [backup service](../../src/sqlite_backup.ts), [pruning](../../src/prune.ts), [directory preparation](../../src/directory.ts), [backup command](../../commands/db_backup.ts).
**Coverage:** [Configure tests](../../tests/configure.spec.ts), [config source tests](../../tests/config_source.spec.ts) and the [packed command type check](../../bin/packed_consumer_commands.ts).

## Acceptance criteria

- In a TypeScript host, the installed `@kevinjohn/adonisjs-sqlite-backup/commands` entry resolves with library declaration checking enabled. `getMetaData()` resolves to `CommandMetaData[]`, and `getCommand(metaData)` resolves to `typeof BaseCommand | null`. See the [shipped declaration](../../commands/main.d.ts).

| Config key      | Control                   | Required/default/conditions                                                                                                             |
| --------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `directory`     | `config/backup.ts` string | May be omitted/empty to disable configured operations; backup root must not contain the live database; a sibling backup folder is valid |
| `connection`    | Lucid connection name     | Optional; defaults to Lucid's configured connection; uses its source and migration table when available                                 |
| `keep`          | Integer                   | Defaults to 7; minimum 1                                                                                                                |
| `lockTimeoutMs` | Integer milliseconds      | Defaults to 0; range 0–2,147,483,647                                                                                                    |
| `requireWal`    | Boolean                   | Defaults to false; true refuses sources not in WAL mode                                                                                 |
| `authenticity`  | Ed25519 key configuration | Optional; omitted by default. See [Archive authentication](../REFERENCE.md#archive-authentication) for keys and operation requirements  |

- Ace configure requires the host's `@adonisjs/assembler` for codemods, writes the config stub unless the config already exists, preserves edits on rerun, and registers the provider and the package command loader (`@kevinjohn/adonisjs-sqlite-backup/commands`), which provides `db:backup` and `db:upgrade`. Configure also registers the Lucid command loader for schema generation after upgrade. The stub calls `defineConfig`, and the service constructor revalidates the host config with `defineConfig`. The provider binds `sqlite.backup` from backup and Lucid config; the boot-aware `@kevinjohn/adonisjs-sqlite-backup/services/main` import resolves the same singleton.
- `defineConfig` rejects invalid `connection`, `requireWal`, `directory`, `keep`, `lockTimeoutMs` and `authenticity` with AdonisJS’s `InvalidArgumentsException`. An absent or empty directory disables configured service operations. List, verify, restore preparation and prune still accept an explicit archive root. Verify and restore preparation apply any configured authenticity policy to that root. Schedule create followed by prune when authentication is omitted or both keys are present. A verification-only host can use a public key alone for recovery and retention, and must leave create out of its schedule.
- At host startup, check the resolved `backup.config.directory` first. When it is empty, configured backups are disabled: the provider still boots, `checkSource()`, `prepareDirectory()`, `create()` and `prune()` without a `directory` fail with `E_BACKUP_DISABLED`; `pruneCooperatively()` rejects with that error, so the host skips them and schedules nothing, and recovery reads take an explicit directory. When it is set and the host creates unsigned backups or has both keys, `checkSource()` can fail fast without making a bundle; call `prepareDirectory()` once to create/tighten the root to `0700` before scheduling create then prune. When the configured live path resolves, `prepareDirectory()` refuses a root containing it with `E_BACKUP_UNSAFE` before creating or changing anything. It ignores invalid source configuration during this layout check to permit borrowed-handle use; the separately called `checkSource()` rejects invalid or unreadable configured sources.
- Service calls to `create()` and `prune()` require an existing backup root and do not recreate a vanished one. The `db:backup create` command calls `prepareDirectory()` before `create()`; callers using the service directly must prepare the root themselves. Use `pruneCooperatively()` for maintenance scheduled in the web process. Host owns scheduling and any later switch to a staged restore file.
- A caller using the [standalone archive lock](../integration/us-int-02-archive-lock.md) provides an existing private root. `archive.acquireLock()` does not check root privacy.

- If the app resolves the singleton without a backup config, the provider raises AdonisJS’s `RuntimeException` with the configure command. Missing config differs from a present config with an empty directory, for which archive overrides are available. [Provider](../../providers/sqlite_backup_provider.ts), [application tests](../../tests/app.spec.ts)

Once set up, follow the [create flow](../create-bundle/us-op-01-create-bundle.md#code-flow) and the [prune flow](../prune-bundles/us-op-05-prune-bundles.md#code-flow).

## User flow

```mermaid
flowchart TD
    A["Run Ace configure; existing config edits are preserved"] --> B["Set config/backup.ts and Lucid SQLite path"]
    B --> C["Choose retention, locking, WAL and optional authentication policy"]
    C --> K{"Configuration valid?"}
    K -->|No| F["Report configuration or setup failure"]
    K -->|Yes| C1{"Resolved backup directory set?"}
    C1 -->|No| C2["Skip startup checks and scheduling; recover with an explicit directory"]
    C1 -->|Yes| S{"Authentication enabled with only the public key?"}
    S -->|Yes| R["Use archive checks for recovery and retention; leave create out of the schedule"]
    S -->|No| D["At startup check source and prepare private root"]
    D --> E{"Source readable and live database outside the root?"}
    E -->|No| F
    E -->|Yes| G["Host schedules create followed by prune"]
```

## Code flow

Scope: operator setup and backup-root behaviour in service and command entry points; scheduling is host-owned.

```mermaid
flowchart TD
    A["configure(command) creates stub only if absent; registers provider and both command loaders"] --> B["Generated config uses defineConfig when loaded"]
    A -.-> T["The build copies commands/main.d.ts over the Ace indexer declaration; the installed loader exposes getMetaData and getCommand"]
    B -->|Invalid| X1["Throw InvalidArgumentsException"]
    B -->|Loaded| B0["Resolve provider lazy singleton"]
    B0 --> B1{"Backup config present?"}
    B1 -->|Missing| X["Throw RuntimeException on singleton resolution"]
    B1 -->|Yes| B2["Provider constructs SqliteBackup; constructor validates config with defineConfig"]
    B2 -->|Invalid| X1
    B2 -->|Valid| O{"Which group of operations?"}
    O -->|List, verify or restore preparation| R["Use supplied directory or configured root; verify and restore pass authenticity; restore resolves live path"]
    R -->|Neither directory set| F0["Service throws E_BACKUP_DISABLED"]
    O -->|Source check, directory prep or create| D0{"Configured directory set?"}
    D0 -->|No| F1["Host skips startup and scheduled work; a direct call throws E_BACKUP_DISABLED"]
    D0 -->|Yes| C{"Which configured operation?"}
    C -->|checkSource| S["Resolve enabled source; open read-only, probe schema and close"]
    C -->|prepareDirectory| P1{"Resolvable configured live path inside root?"}
    P1 -->|Yes| P2["Throw E_BACKUP_UNSAFE before creating or changing the root"]
    P1 -->|No| P["Create or tighten root to 0700"]
    C -->|Service create| D["Select configured or borrowed source and call createBundle"]
    D --> G["Validate authentication and resolve source, then assert private root and safe layout before archive lock; join create flow"]
    O -->|Service prune| P3["Use supplied directory or configured root; reject one containing resolvable live source and dispatch to synchronous or cooperative prune"]
    P3 -->|Neither directory set| F0
    P3 --> P4["Validate keep and assert private root before archive lock; join prune flow"]
    C -->|db:backup create| H1["Check source/root layout"]
    H1 --> H["Command calls prepareDirectory"]
    H --> I["Command calls backup.create"]
    I --> D
    L["BackupArchive.acquireLock on caller-provided root"] --> L1["acquireLock operates on existing root; caller ensures privacy"]
```

**Code references:** [configure hook](../../configure.ts), [build and export map](../../package.json), [loader declaration](../../commands/main.d.ts), [provider](../../providers/sqlite_backup_provider.ts), [config validation](../../src/define_config.ts), [service preparation, create and prune](../../src/sqlite_backup.ts), [prune root check](../../src/prune.ts), [standalone archive export](../../index.ts), [lock implementation](../../src/lock.ts), [db:backup create preparation](../../commands/db_backup.ts), [README startup contract](../../README.md#service-and-configuration).
