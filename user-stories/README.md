# User story catalogue

Operator journeys for configuring the SQLite source and private backup root, creating and inspecting bundles, staging a restore copy, pruning retained data, backing up before migrations, and checking operator preconditions for stopped-server commands. The catalogue also covers programmatic backups, archive coordination and service overrides for tests.

Source baseline: [`ee6a171`](https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/commit/ee6a171bb871fe4d837d36464c5934c634b28e75) (release v0.6.0).

Prune and stopped-server operator stories were refreshed against main at `0840c142` (PR #164).

Setup, programmatic backups and the affected bundle operations were refreshed against [`46408b1`](https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/commit/46408b1d2c1937aa89ddda9a1abd507caadb1e20) for unreleased opt-in archive authentication (PR #167). The operations themselves are available in [v0.7.0](https://github.com/Kevinjohn/oss-adonisjs-sqlite-backup/tree/v0.7.0).

The README and source define available operations. “Operator” describes where the operation runs; it is not evidence of runtime verification.

## Index

| Story                                                                                                           | Operation                                                                           | Access               | Status     |
| --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------- | ---------- |
| [US-SETUP-01 — Configure and prepare backup operations](setup/us-setup-01-configure-backups.md)                 | Configure and prepare backup operations                                             | Application operator | Operator   |
| [US-OP-01 — Create a verified backup bundle](create-bundle/us-op-01-create-bundle.md)                           | Create a verified backup bundle                                                     | Host operator        | Operator   |
| [US-OP-02 — List published backup bundles](list-bundles/us-op-02-list-bundles.md)                               | List published backup bundles                                                       | Host operator        | Operator   |
| [US-OP-03 — Verify a published backup bundle](verify-bundle/us-op-03-verify-bundle.md)                          | Verify a published backup bundle                                                    | Host operator        | Operator   |
| [US-OP-04 — Prepare a verified restore copy](prepare-restore/us-op-04-prepare-restore.md)                       | Prepare a verified restore copy without live replacement                            | Host operator        | Operator   |
| [US-OP-05 — Prune older and unfinished backup bundles](prune-bundles/us-op-05-prune-bundles.md)                 | Prune older and unfinished backup bundles                                           | Host operator        | Operator   |
| [US-OP-06 — Back up, then migrate the database](upgrade-database/us-op-06-upgrade-database.md)                  | Create a pre-migration backup bundle, then run pending migrations with `db:upgrade` | Host operator        | Operator   |
| [US-OP-07 — Run a stopped-server operator command](operator-guards/us-op-07-stopped-server-operator-command.md) | Check operator preconditions with `OperatorDatabase`                                | Host operator        | Operator   |
| [US-INT-01 — Run backups from a host application](integration/us-int-01-programmatic-backups.md)                | Select a source and consume a verified result                                       | Host developer       | Public API |
| [US-INT-02 — Coordinate a host operation with archive writers](integration/us-int-02-archive-lock.md)           | Acquire and release an archive lock                                                 | Host developer       | Public API |
| [US-INT-03 — Override the backup service during a test](integration/us-int-03-fake-backup-service.md)           | Override selected methods on the configured backup service                          | Host developer       | Public API |

## Catalogue records

- [Portable story template](TEMPLATE.md)
- [Roles and source map](REFERENCE.md)
- [Capability coverage](COVERAGE.md)
- [Decision gaps](GAPS.md)
