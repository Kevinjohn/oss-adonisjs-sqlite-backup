# API overview

The root package is `@kevinjohn/adonisjs-sqlite-backup`. Use the source entrypoints below to find its
public declarations.

| Import path, relative to the package name | Source                                                                                                                                                                                                                           |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Root                                      | [Package entrypoint](https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/blob/main/index.ts) and [configure](https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/blob/main/configure.ts)                                 |
| `/types`                                  | [Public types](https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/blob/main/src/types.ts)                                                                                                                                   |
| `/commands`                               | Ace commands [`db:backup`](https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/blob/main/commands/db_backup.ts) and [`db:upgrade`](https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/blob/main/commands/db_upgrade.ts) |
| `/services/main`                          | [Configured service](https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/blob/main/services/main.ts)                                                                                                                         |
| `/sqlite_backup_provider`                 | [AdonisJS provider](https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/blob/main/providers/sqlite_backup_provider.ts)                                                                                                       |
| `/testing`                                | [Test helpers](https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/blob/main/src/testing/main.ts)                                                                                                                            |

The root exports [`BackupArchive`](https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/blob/main/src/backup_archive.ts) for standalone archive operations,
[`SqliteBackup`](https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/blob/main/src/sqlite_backup.ts) for operations using application configuration, and
[`OperatorDatabase`](https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/blob/main/src/operator.ts) for exclusive database maintenance.

The installed `/commands` entry includes [an Ace loader declaration](https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/blob/main/commands/main.d.ts).
`getMetaData()` resolves to Ace command metadata. `getCommand(metaData)` resolves to a command class
or `null`. The loader provides `db:backup` and `db:upgrade`.

## Generate and preview the API reference

From the repository root with Node.js 24 (24.11.1 or later) and pnpm, install the locked dependencies and start the
documentation development server.

```sh
pnpm install --frozen-lockfile
pnpm docs:dev
```

Open the URL Astro prints and select **Generated API** in the sidebar. The generated reference is at
`/reference/api/` under the site's base path. To generate the API and build the complete static site,
run `pnpm docs:build`. To generate only the TypeDoc Markdown, run `pnpm docs:api`.
